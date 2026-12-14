package service

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/types"

	"github.com/bytedance/gopkg/util/gopool"
	"github.com/gin-gonic/gin"
)

// 套餐额度在错误消息里的文字渲染，以及 Sub2API 账号池无可用账号的处理。
// 「无可用渠道」的额度增强消息（middleware）和请求过程中的账号池耗尽识别
// （controller 的 relay 循环）共用这里的格式化，保证两处文案一致。

// FormatPlanQuotaLines 把渠道额度状态渲染成错误消息行：每个渠道一行，
// 账号池渠道另起缩进的逐账号明细行。
func FormatPlanQuotaLines(c *gin.Context, statuses []ChannelQuotaStatus) []string {
	lines := make([]string, 0, len(statuses)*2)
	for _, s := range statuses {
		lines = append(lines, formatPlanQuotaLine(c, s.Label, s.Usage, s.Stale, "")...)
	}
	return lines
}

// formatPlanQuotaLine 渲染一个渠道（或账号）的额度行，形如
// 「渠道1：5小时窗口 100% 已用，约 1h43m 后重置（14:30）；每周窗口 61% 已用，约 3d16h 后重置（12-12 14:21）」。
func formatPlanQuotaLine(c *gin.Context, label string, usage *ZhipuUsageInfo, stale bool, indent string) []string {
	detail := FormatPlanQuotaWindows(c, usage)
	switch {
	case detail == "":
		detail = i18n.T(c, i18n.MsgDistributorQuotaUnknown)
	case stale:
		detail += i18n.T(c, i18n.MsgDistributorQuotaStale, map[string]any{
			"Time": time.Unix(usage.UpdatedAt, 0).Format("2006-01-02 15:04"),
		})
	}
	lines := []string{indent + i18n.T(c, i18n.MsgDistributorQuotaChannelLine, map[string]any{
		"Channel": label,
		"Detail":  detail,
	})}
	// 账号池明细：只有多个账号时才展开，单账号时汇总行已经等于明细
	if usage != nil && len(usage.Accounts) > 1 {
		for i := range usage.Accounts {
			lines = append(lines, formatPlanAccountLine(c, &usage.Accounts[i], indent+"  ")...)
		}
	}
	return lines
}

// formatPlanAccountLine 渲染账号池里单个账号的额度行，账号状态异常时附注状态。
func formatPlanAccountLine(c *gin.Context, account *PlanAccountUsage, indent string) []string {
	accountUsage := &ZhipuUsageInfo{FiveHour: account.FiveHour, Weekly: account.Weekly}
	lines := formatPlanQuotaLine(c, account.Label, accountUsage, false, indent)
	if account.Status != "" && account.Status != "active" {
		lines[0] += i18n.T(c, i18n.MsgSub2APIAccountStatus, map[string]any{"Status": account.Status})
	}
	return lines
}

// FormatPlanQuotaWindows 拼接 5小时/每周两个窗口的用量描述，"；"分隔。未知返回空串。
func FormatPlanQuotaWindows(c *gin.Context, usage *ZhipuUsageInfo) string {
	if usage == nil {
		return ""
	}
	var parts []string
	if usage.FiveHour != nil {
		parts = append(parts, formatPlanQuotaWindow(c, i18n.MsgDistributorQuotaLabelFiveHour, usage.FiveHour))
	}
	if usage.Weekly != nil {
		parts = append(parts, formatPlanQuotaWindow(c, i18n.MsgDistributorQuotaLabelWeekly, usage.Weekly))
	}
	return strings.Join(parts, "；")
}

func formatPlanQuotaWindow(c *gin.Context, labelKey string, w *ZhipuUsageWindow) string {
	percent := strconv.FormatFloat(w.UsedPercent, 'f', 0, 64)
	if w.ResetAt > time.Now().Unix() {
		return i18n.T(c, i18n.MsgDistributorQuotaWindow, map[string]any{
			"Label":     i18n.T(c, labelKey),
			"Percent":   percent,
			"Countdown": FormatPlanQuotaCountdown(w.ResetAt),
			"Time":      formatPlanQuotaResetTime(w.ResetAt, time.Now()),
		})
	}
	return i18n.T(c, i18n.MsgDistributorQuotaWindowNoReset, map[string]any{
		"Label":   i18n.T(c, labelKey),
		"Percent": percent,
	})
}

// FormatPlanQuotaCountdown 重置时间倒计时人性化：5m / 1h43m / 3d16h
func FormatPlanQuotaCountdown(resetAt int64) string {
	d := time.Until(time.Unix(resetAt, 0)).Round(time.Minute)
	if d <= 0 {
		return "<1m"
	}
	days := int(d.Hours()) / 24
	hours := int(d.Hours()) % 24
	minutes := int(d.Minutes()) % 60
	switch {
	case days > 0:
		return strconv.Itoa(days) + "d" + strconv.Itoa(hours) + "h"
	case hours > 0:
		return strconv.Itoa(hours) + "h" + strconv.Itoa(minutes) + "m"
	default:
		return strconv.Itoa(minutes) + "m"
	}
}

// formatPlanQuotaResetTime 重置时刻的紧凑显示：当天只显示时分(14:23)，
// 跨天显示 月-日 时分(12-11 14:23)。
func formatPlanQuotaResetTime(resetAt int64, now time.Time) string {
	t := time.Unix(resetAt, 0)
	if t.Year() == now.Year() && t.YearDay() == now.YearDay() {
		return t.Format("15:04")
	}
	return t.Format("01-02 15:04")
}

// HandleSub2APIPoolUnavailable 识别 Sub2API「账号池无可用账号」，转成对客户端友好的错误。
//
// Sub2API 在账号池无账号可调度时返回 503，而 Codex CLI 等客户端把 5xx 当成临时故障
// 反复重试。这里改成 429 rate_limit_error + 原始报错 + 各账号额度与恢复时间，并标记
// 不重试；开启了自动禁用时同时禁用渠道，后续请求不再打到 Sub2API（额度恢复后由
// 渠道测试自动启用，与 GLM 套餐渠道一致）。
//
// 只对配置了 Sub2API 管理密钥的渠道生效，其余渠道原样返回。
func HandleSub2APIPoolUnavailable(c *gin.Context, channelId int, err *types.NewAPIError) *types.NewAPIError {
	if err == nil || !IsSub2APIPoolUnavailableError(err) {
		return err
	}
	ch, chErr := model.CacheGetChannel(channelId)
	if chErr != nil || !IsSub2APIQuotaChannel(ch) {
		return err
	}

	original := planQuotaOriginalMessage(err)
	usage := refreshPlanUsageForMessage(c.Request.Context(), ch)
	var sb strings.Builder
	switch {
	case usage == nil:
		sb.WriteString(i18n.T(c, i18n.MsgSub2APIPoolUnknown, map[string]any{"Original": original}))
	default:
		headerKey := i18n.MsgSub2APIPoolUnavailable
		if Sub2APIPoolExhausted(usage) {
			headerKey = i18n.MsgSub2APIPoolExhausted
		}
		sb.WriteString(i18n.T(c, headerKey, map[string]any{"Original": original}))
		for i := range usage.Accounts {
			for _, line := range formatPlanAccountLine(c, &usage.Accounts[i], "") {
				sb.WriteString("\n")
				sb.WriteString(line)
			}
		}
		if len(usage.Accounts) == 0 {
			if detail := FormatPlanQuotaWindows(c, usage); detail != "" {
				sb.WriteString("\n")
				sb.WriteString(detail)
			}
		}
	}
	message := sb.String()

	if common.AutomaticDisableChannelEnabled && ch.GetAutoBan() {
		channelError := types.NewChannelError(ch.Id, ch.Type, ch.Name, ch.ChannelInfo.IsMultiKey, common.GetContextKeyString(c, constant.ContextKeyChannelKey), ch.GetAutoBan())
		gopool.Go(func() {
			DisableChannel(*channelError, "Sub2API 账号池无可用账号")
		})
	}
	return types.WithClaudeError(types.ClaudeError{Type: "rate_limit_error", Message: message}, http.StatusTooManyRequests, types.ErrOptionWithSkipRetry())
}

// planQuotaOriginalMessage 取上游原始报错的简短说明，去掉可能带出的响应体并限长。
func planQuotaOriginalMessage(err *types.NewAPIError) string {
	msg := ""
	switch relayErr := err.RelayError.(type) {
	case types.OpenAIError:
		msg = relayErr.Message
	case types.ClaudeError:
		msg = relayErr.Message
	}
	if strings.TrimSpace(msg) == "" {
		msg = err.Error()
	}
	msg = strings.TrimSpace(msg)
	if idx := strings.Index(msg, ", body:"); idx > 0 {
		msg = msg[:idx]
	}
	if runes := []rune(msg); len(runes) > 120 {
		msg = string(runes[:120]) + "…"
	}
	return msg
}

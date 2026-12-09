package middleware

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

// 分组渠道额度状态错误增强：
// GLM 套餐渠道因 5 小时/每周额度限制全部被自动禁用后，"无可用渠道"的 503
// 在 Claude Code 等客户端只会显示成"模型不存在/无权限"。这里把该分组每个渠道的
// 套餐用量与恢复时间拼进错误消息，用户能直接看到什么时候可用。
// 渠道名脱敏（渠道1/渠道2…），与用户概览面板的展示保持一致。

// quotaStatusTimeout 整个额度状态构建（含并行实时刷新）的总预算
const quotaStatusTimeout = 8 * time.Second

// quotaStatusMessage 若分组+模型下存在"自动禁用"的智谱套餐渠道，
// 返回带各渠道额度状态与恢复时间的完整错误消息；否则返回空串（沿用原消息）。
func quotaStatusMessage(c *gin.Context, group, modelName string) string {
	// auto 分组无法直接对应渠道，退回用户自身分组
	if group == "" || group == "auto" {
		group = common.GetContextKeyString(c, constant.ContextKeyUserGroup)
		if group == "" || group == "auto" {
			return ""
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), quotaStatusTimeout)
	defer cancel()
	statuses := service.GetDisabledGroupQuotaStatus(ctx, group, modelName)
	if len(statuses) == 0 {
		return ""
	}

	var sb strings.Builder
	sb.WriteString(i18n.T(c, i18n.MsgDistributorNoAvailableChannelQuota, map[string]any{
		"Group": group,
		"Model": modelName,
	}))
	for _, s := range statuses {
		sb.WriteString("\n")
		sb.WriteString(formatChannelQuotaLine(c, s))
	}
	return sb.String()
}

// formatChannelQuotaLine 渲染单渠道行：渠道1：5小时窗口 100% 已用，约 1h43m 后重置；每周窗口 61% 已用，约 3d16h 后重置
func formatChannelQuotaLine(c *gin.Context, s service.ChannelQuotaStatus) string {
	detail := formatQuotaWindows(c, s.Usage)
	if detail == "" {
		detail = i18n.T(c, i18n.MsgDistributorQuotaUnknown)
	} else if s.Stale && s.Usage != nil {
		detail += i18n.T(c, i18n.MsgDistributorQuotaStale, map[string]any{
			"Time": time.Unix(s.Usage.UpdatedAt, 0).Format("2006-01-02 15:04"),
		})
	}
	return i18n.T(c, i18n.MsgDistributorQuotaChannelLine, map[string]any{
		"Channel": s.Label,
		"Detail":  detail,
	})
}

// formatQuotaWindows 拼接 5 小时/每周两个窗口的用量描述，"；"分隔
func formatQuotaWindows(c *gin.Context, usage *service.ZhipuUsageInfo) string {
	if usage == nil {
		return ""
	}
	var parts []string
	if usage.FiveHour != nil {
		parts = append(parts, formatQuotaWindowLine(c, i18n.MsgDistributorQuotaLabelFiveHour, usage.FiveHour))
	}
	if usage.Weekly != nil {
		parts = append(parts, formatQuotaWindowLine(c, i18n.MsgDistributorQuotaLabelWeekly, usage.Weekly))
	}
	return strings.Join(parts, "；")
}

func formatQuotaWindowLine(c *gin.Context, labelKey string, w *service.ZhipuUsageWindow) string {
	percent := fmt.Sprintf("%.0f", w.UsedPercent)
	if w.ResetAt > time.Now().Unix() {
		return i18n.T(c, i18n.MsgDistributorQuotaWindow, map[string]any{
			"Label":     i18n.T(c, labelKey),
			"Percent":   percent,
			"Countdown": formatQuotaCountdown(w.ResetAt),
			"Time":      formatQuotaResetTime(w.ResetAt, time.Now()),
		})
	}
	return i18n.T(c, i18n.MsgDistributorQuotaWindowNoReset, map[string]any{
		"Label":   i18n.T(c, labelKey),
		"Percent": percent,
	})
}

// formatQuotaResetTime 重置时刻的紧凑显示：当天只显示时分(14:23)，
// 跨天显示 月-日 时分(12-11 14:23)。
func formatQuotaResetTime(resetAt int64, now time.Time) string {
	t := time.Unix(resetAt, 0)
	if t.Year() == now.Year() && t.YearDay() == now.YearDay() {
		return t.Format("15:04")
	}
	return t.Format("01-02 15:04")
}

// formatQuotaCountdown 重置时间倒计时人性化：5m / 1h43m / 3d16h
func formatQuotaCountdown(resetAt int64) string {
	d := time.Until(time.Unix(resetAt, 0)).Round(time.Minute)
	if d <= 0 {
		return "<1m"
	}
	days := int(d.Hours()) / 24
	hours := int(d.Hours()) % 24
	minutes := int(d.Minutes()) % 60
	switch {
	case days > 0:
		return fmt.Sprintf("%dd%dh", days, hours)
	case hours > 0:
		return fmt.Sprintf("%dh%dm", hours, minutes)
	default:
		return fmt.Sprintf("%dm", minutes)
	}
}

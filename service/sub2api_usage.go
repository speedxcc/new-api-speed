package service

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/types"
)

// Sub2API 账号池套餐用量。
//
// new-api → Sub2API → ChatGPT 账号 的链路里，new-api 只看得到 Sub2API 的 API Key，
// 真正受限的是背后每个 ChatGPT 账号的 Codex 5小时/每周窗口。Sub2API 的 /v1/usage
// 只返回 API Key 自身的余额，账号窗口只能走管理接口（请求头 x-api-key: 管理密钥）：
//
//	GET /api/v1/admin/accounts?platform=openai&type=oauth   账号列表
//	GET /api/v1/admin/openai/accounts/:id/quota             单账号 rate_limit 窗口
//
// 渠道的「Sub2API 管理密钥」填了才启用，不靠渠道类型或域名猜（Sub2API 渠道常按
// OpenAI 类型配置）。账号池无账号可调度时 Sub2API 对客户端返回
// 503 api_error "No available accounts"，见 IsSub2APIPoolUnavailableError。

const (
	sub2apiAdminAccountsPath = "/api/v1/admin/accounts"
	sub2apiAdminQuotaPathFmt = "/api/v1/admin/openai/accounts/%d/quota"
	sub2apiListPageSize      = 200
	sub2apiMaxPages          = 20 // 防御：分页异常时最多拉 20 页

	// sub2apiShortWindowMax 是 5小时窗口的长度上限。Sub2API 的窗口自带
	// limit_window_seconds，用它归类而不是依赖返回顺序或重置时间。
	sub2apiShortWindowMax = 6 * time.Hour
)

// IsSub2APIQuotaChannel 判断渠道是否配置了 Sub2API 管理密钥（即按账号池读取套餐用量）。
func IsSub2APIQuotaChannel(ch *model.Channel) bool {
	if ch == nil {
		return false
	}
	return strings.TrimSpace(ch.GetSetting().Sub2APIAdminKey) != ""
}

// IsPlanUsageChannel 判断渠道是否按「套餐用量」而非余额展示：智谱套餐渠道，
// 或配置了 Sub2API 管理密钥的渠道。
func IsPlanUsageChannel(ch *model.Channel) bool {
	return IsZhipuUsageChannel(ch) || IsSub2APIQuotaChannel(ch)
}

// Sub2APISiteBase 把渠道 base_url 归一成 Sub2API 站点根：去掉末尾斜杠和 /v1，
// 保留反向代理的路径前缀（管理接口挂在站点根的 /api/v1 下）。
func Sub2APISiteBase(baseURL string) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if strings.HasSuffix(base, "/v1") {
		base = strings.TrimSuffix(base, "/v1")
	}
	return base
}

// sub2apiEnvelope 的 code 兼容两种形式：业务响应是数值（成功为 0），
// 管理密钥鉴权错误（middleware）是字符串（如 "FORBIDDEN"、"INVALID_ADMIN_KEY"）。
type sub2apiEnvelope struct {
	Code    json.RawMessage `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

// sub2apiCodeText 返回信封业务码文本；成功（数值 0 / "0" / 缺失）返回空串。
func sub2apiCodeText(raw json.RawMessage) string {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return ""
	}
	s = strings.Trim(s, `"`)
	if s == "0" {
		return ""
	}
	return s
}

// sub2apiGetRaw 调用 Sub2API 管理接口并返回原始响应体。非 2xx 或业务码非 0 时报错，
// 错误信息带上 Sub2API 返回的 message（如管理密钥无效）。
func sub2apiGetRaw(ctx context.Context, client *http.Client, rawURL, adminKey string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-api-key", adminKey)
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}

	// 非 JSON 响应（如网关错误页）按 HTTP 状态码报错
	var env sub2apiEnvelope
	_ = json.Unmarshal(body, &env)
	codeText := sub2apiCodeText(env.Code)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(env.Message)
		if codeText != "" && !strings.Contains(msg, codeText) {
			msg = strings.TrimSpace(codeText + " " + msg)
		}
		if msg == "" {
			msg = resp.Status
		}
		return nil, fmt.Errorf("Sub2API 接口返回错误: %d %s", resp.StatusCode, msg)
	}
	if codeText != "" {
		return nil, fmt.Errorf("Sub2API 接口返回错误: %s %s", codeText, strings.TrimSpace(env.Message))
	}
	return body, nil
}

type sub2apiAccountPage struct {
	IDs    []int64 // 账号 id，按接口返回顺序
	Status []string
	Total  int
}

// ParseSub2APIAccountPage 解析管理接口的账号列表（data.items / data.total），
// 跳过非法 id。
func ParseSub2APIAccountPage(body []byte) (sub2apiAccountPage, error) {
	var env sub2apiEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		return sub2apiAccountPage{}, fmt.Errorf("解析 Sub2API 账号列表失败: %w", err)
	}
	if code := sub2apiCodeText(env.Code); code != "" {
		return sub2apiAccountPage{}, fmt.Errorf("Sub2API 账号列表查询失败: %s %s", code, strings.TrimSpace(env.Message))
	}
	var page struct {
		Items []struct {
			ID     int64  `json:"id"`
			Status string `json:"status"`
		} `json:"items"`
		Total int `json:"total"`
	}
	if err := json.Unmarshal(env.Data, &page); err != nil {
		return sub2apiAccountPage{}, fmt.Errorf("解析 Sub2API 账号列表失败: %w", err)
	}
	result := sub2apiAccountPage{Total: page.Total}
	for _, item := range page.Items {
		if item.ID <= 0 {
			continue
		}
		result.IDs = append(result.IDs, item.ID)
		result.Status = append(result.Status, item.Status)
	}
	return result, nil
}

// sub2apiListOpenAIAccounts 拉取 Sub2API 里全部 OpenAI OAuth 账号（ChatGPT 订阅账号）。
// API Key 类型的 OpenAI 账号没有 5小时/每周窗口，不在其中。
func sub2apiListOpenAIAccounts(ctx context.Context, client *http.Client, siteBase, adminKey string) (sub2apiAccountPage, error) {
	all := sub2apiAccountPage{}
	for page := 1; page <= sub2apiMaxPages; page++ {
		url := fmt.Sprintf("%s%s?platform=openai&type=oauth&page=%d&page_size=%d", siteBase, sub2apiAdminAccountsPath, page, sub2apiListPageSize)
		body, err := sub2apiGetRaw(ctx, client, url, adminKey)
		if err != nil {
			return sub2apiAccountPage{}, err
		}
		listed, err := ParseSub2APIAccountPage(body)
		if err != nil {
			return sub2apiAccountPage{}, err
		}
		all.IDs = append(all.IDs, listed.IDs...)
		all.Status = append(all.Status, listed.Status...)
		all.Total = listed.Total
		// 该页取全了说明没有下一页；Total 缺失（0）时同样靠页内条数收敛
		if len(listed.IDs) < sub2apiListPageSize || len(all.IDs) >= listed.Total {
			break
		}
	}
	return all, nil
}

// sub2apiQuotaWindow 是 Sub2API 管理接口返回的单个限流窗口。
type sub2apiQuotaWindow struct {
	UsedPercent        float64 `json:"used_percent"`
	LimitWindowSeconds int64   `json:"limit_window_seconds"`
	ResetAfterSeconds  int64   `json:"reset_after_seconds"`
	ResetAt            int64   `json:"reset_at"`
}

type sub2apiRateLimit struct {
	Allowed         bool                `json:"allowed"`
	LimitReached    bool                `json:"limit_reached"`
	PrimaryWindow   *sub2apiQuotaWindow `json:"primary_window"`
	SecondaryWindow *sub2apiQuotaWindow `json:"secondary_window"`
}

type sub2apiQuota struct {
	PlanType  string            `json:"plan_type"`
	RateLimit *sub2apiRateLimit `json:"rate_limit"`
}

// sub2apiUnix 把重置时间归一成 unix 秒，兼容秒/毫秒；无效返回 0。
func sub2apiUnix(v int64) int64 {
	switch {
	case v > 1e12:
		return v / 1000
	case v > 1e9:
		return v
	default:
		return 0
	}
}

// toPlanWindow 把 Sub2API 窗口转成通用用量窗口。重置时间优先用接口给的 reset_at，
// 缺失时用 now + reset_after_seconds 推算。
func (w *sub2apiQuotaWindow) toPlanWindow(now time.Time) *ZhipuUsageWindow {
	if w == nil {
		return nil
	}
	resetAt := sub2apiUnix(w.ResetAt)
	if resetAt == 0 && w.ResetAfterSeconds > 0 {
		resetAt = now.Add(time.Duration(w.ResetAfterSeconds) * time.Second).Unix()
	}
	return &ZhipuUsageWindow{UsedPercent: w.UsedPercent, ResetAt: resetAt}
}

// ParseSub2APIQuota 解析单账号额度响应（完整的 code/message/data 信封），
// 按 limit_window_seconds 把窗口归入 5小时（≤6h）或每周（更长）。
func ParseSub2APIQuota(body []byte, now time.Time) (PlanAccountUsage, error) {
	var env sub2apiEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		return PlanAccountUsage{}, fmt.Errorf("解析 Sub2API 额度响应失败: %w", err)
	}
	if code := sub2apiCodeText(env.Code); code != "" {
		return PlanAccountUsage{}, fmt.Errorf("Sub2API 额度查询失败: %s %s", code, strings.TrimSpace(env.Message))
	}
	var quota sub2apiQuota
	if err := json.Unmarshal(env.Data, &quota); err != nil {
		return PlanAccountUsage{}, fmt.Errorf("解析 Sub2API 额度响应失败: %w", err)
	}
	account := PlanAccountUsage{PlanType: quota.PlanType}
	if quota.RateLimit != nil {
		account.LimitReached = quota.RateLimit.LimitReached
		for _, w := range []*sub2apiQuotaWindow{quota.RateLimit.PrimaryWindow, quota.RateLimit.SecondaryWindow} {
			if w == nil {
				continue
			}
			window := w.toPlanWindow(now)
			if time.Duration(w.LimitWindowSeconds)*time.Second <= sub2apiShortWindowMax {
				account.FiveHour = window
			} else {
				account.Weekly = window
			}
		}
	}
	return account, nil
}

// planAccountExhausted 单账号是否已额度用满：Sub2API 标记 limit_reached，
// 或任一窗口已用 ≥100%。
func planAccountExhausted(a *PlanAccountUsage) bool {
	if a == nil {
		return false
	}
	if a.LimitReached {
		return true
	}
	return (a.FiveHour != nil && a.FiveHour.UsedPercent >= 100) ||
		(a.Weekly != nil && a.Weekly.UsedPercent >= 100)
}

// planAccountKnown 账号额度是否已知（至少查到一个窗口）。
func planAccountKnown(a *PlanAccountUsage) bool {
	return a != nil && (a.FiveHour != nil || a.Weekly != nil)
}

// Sub2APIPoolExhausted 账号池是否已额度耗尽：每个账号的 5小时或每周窗口都已用满。
// 任一账号额度未知或仍有剩余即为 false。
func Sub2APIPoolExhausted(usage *ZhipuUsageInfo) bool {
	if usage == nil || len(usage.Accounts) == 0 {
		return false
	}
	for i := range usage.Accounts {
		if !planAccountKnown(&usage.Accounts[i]) || !planAccountExhausted(&usage.Accounts[i]) {
			return false
		}
	}
	return true
}

// 账号在可用性排序里的档位，数值越小越可用。
const (
	accountStateAvailable = iota // 已知有剩余额度
	accountStateUnknown          // 额度未知（窗口查询失败）
	accountStateExhausted
)

func sub2apiAccountState(a *PlanAccountUsage) int {
	switch {
	case !planAccountKnown(a):
		return accountStateUnknown
	case planAccountExhausted(a):
		return accountStateExhausted
	default:
		return accountStateAvailable
	}
}

// sub2apiWindowUsed 窗口已用百分比，未知为 +Inf（排在最后）。
func sub2apiWindowUsed(w *ZhipuUsageWindow) float64 {
	if w == nil {
		return math.Inf(1)
	}
	return w.UsedPercent
}

// sub2apiAccountLess 账号可用性排序：有剩余额度 < 未知 < 已用满；同档依次比较
// 5小时用量、每周用量（少的优先），用量相同则 5小时窗口先重置的优先。
func sub2apiAccountLess(a, b *PlanAccountUsage) bool {
	if sa, sb := sub2apiAccountState(a), sub2apiAccountState(b); sa != sb {
		return sa < sb
	}
	if ua, ub := sub2apiWindowUsed(a.FiveHour), sub2apiWindowUsed(b.FiveHour); ua != ub {
		return ua < ub
	}
	if ua, ub := sub2apiWindowUsed(a.Weekly), sub2apiWindowUsed(b.Weekly); ua != ub {
		return ua < ub
	}
	ra, rb := sub2apiWindowResetAt(a.FiveHour), sub2apiWindowResetAt(b.FiveHour)
	return ra < rb
}

// sub2apiWindowResetAt 取窗口重置时间，未知（0）排最后。
func sub2apiWindowResetAt(w *ZhipuUsageWindow) int64 {
	if w == nil || w.ResetAt <= 0 {
		return math.MaxInt64
	}
	return w.ResetAt
}

// BuildSub2APIUsage 把账号池的逐账号用量汇总成渠道用量：FiveHour/Weekly 取池内
// 最可用的账号，Level 为各账号套餐类型的去重集合。accounts 的顺序即「账号N」编号。
func BuildSub2APIUsage(accounts []PlanAccountUsage, now time.Time) *ZhipuUsageInfo {
	usage := &ZhipuUsageInfo{Provider: "sub2api", UpdatedAt: now.Unix()}
	if len(accounts) > 0 {
		usage.Accounts = append([]PlanAccountUsage(nil), accounts...)
	}
	best := -1
	for i := range accounts {
		if best < 0 || sub2apiAccountLess(&accounts[i], &accounts[best]) {
			best = i
		}
	}
	if best >= 0 {
		usage.FiveHour = accounts[best].FiveHour
		usage.Weekly = accounts[best].Weekly
	}
	levels := make([]string, 0, 2)
	for i := range accounts {
		if level := strings.TrimSpace(accounts[i].PlanType); level != "" && !containsString(levels, level) {
			levels = append(levels, level)
		}
	}
	sort.Strings(levels)
	usage.Level = strings.Join(levels, "/")
	return usage
}

func containsString(list []string, s string) bool {
	for _, item := range list {
		if item == s {
			return true
		}
	}
	return false
}

// IsSub2APIPoolUnavailableError 判断上游错误是否为 Sub2API「账号池无可用账号/额度耗尽」。
// 真实 Sub2API 的形态（gateway_handler / billing_error_details）：
//   - 503 api_error       "No available accounts[: 原因]"
//   - 429 rate_limit_error "All available accounts are currently rate-limited. Please retry later."
//   - 429 rate_limit_error "Upstream rate limit exceeded, please retry later"
//   - 429 rate_limit_exceeded "api key 5小时限额已用完" 等 API Key 限额
//   - 429 rate_limit_exceeded "Daily usage quota exhausted for this platform."
//   - 旧版本/上游透传 429 usage_limit_reached
// 瞬时类（不该停用渠道、不该出额度卡片）一律排除：
// RPM 限流（group/user requests-per-minute）与网关队列/并发满
// （"Too many pending requests"，code= gateway_queue_full）。
func IsSub2APIPoolUnavailableError(err *types.NewAPIError) bool {
	if err == nil {
		return false
	}
	if err.StatusCode != http.StatusTooManyRequests && err.StatusCode != http.StatusServiceUnavailable {
		return false
	}
	// 上游 message/type/code 拼进匹配文本：NewAPIError.Error() 不一定带全上游消息
	msg := strings.ToLower(err.Error())
	var codeText string
	switch relayErr := err.RelayError.(type) {
	case types.OpenAIError:
		msg += " " + strings.ToLower(relayErr.Message) + " " + strings.ToLower(relayErr.Type)
		codeText = strings.ToLower(fmt.Sprintf("%v", relayErr.Code))
		msg += " " + codeText
	case types.ClaudeError:
		msg += " " + strings.ToLower(relayErr.Message) + " " + strings.ToLower(relayErr.Type)
		codeText = strings.ToLower(relayErr.Type)
	}
	for _, transient := range []string{"too many pending requests", "per-minute", "rpm ", "rpm_", "gateway_queue_full"} {
		if strings.Contains(msg, transient) {
			return false
		}
	}
	for _, keyword := range []string{
		"no available account",                              // 账号池空（503）
		"all available accounts are currently rate-limited", // 全账号限流（responses 路径）
		"upstream rate limit exceeded",                      // 上游限流汇总（chat 路径）
		"usage_limit_reached",                               // 旧版/上游透传
		"usage limit",                                       // 同上的宽松变体
		"quota exhausted",                                   // 用户平台日/周额度耗尽
		"限额已用完",                                             // API Key 5h/1d/7d 限额（中文消息）
	} {
		if strings.Contains(msg, keyword) {
			return true
		}
	}
	return strings.Contains(codeText, "usage_limit") || strings.Contains(codeText, "rate_limit_exceeded")
}

// RefreshSub2APIUsageLive 通过 Sub2API 管理接口拉取账号池里全部 OpenAI OAuth 账号的
// 额度窗口并持久化到渠道 usage_info。任一账号查询成功即视为刷新成功（失败的账号
// 额度记为未知），全部失败才返回 err。
func RefreshSub2APIUsageLive(ctx context.Context, ch *model.Channel) (*ZhipuUsageInfo, error) {
	adminKey := strings.TrimSpace(ch.GetSetting().Sub2APIAdminKey)
	if adminKey == "" {
		return nil, fmt.Errorf("未配置 Sub2API 管理密钥")
	}
	client, err := GetHttpClientWithProxy(ch.GetSetting().Proxy)
	if err != nil {
		return nil, err
	}
	siteBase := Sub2APISiteBase(ch.GetBaseURL())
	listed, err := sub2apiListOpenAIAccounts(ctx, client, siteBase, adminKey)
	if err != nil {
		return nil, err
	}
	if len(listed.IDs) == 0 {
		return nil, fmt.Errorf("Sub2API 中没有 OpenAI OAuth 账号")
	}

	now := time.Now()
	accounts := make([]PlanAccountUsage, len(listed.IDs))
	var wg sync.WaitGroup
	var mu sync.Mutex
	succeeded := 0
	for i, id := range listed.IDs {
		// 按账号 id 升序编号，保证「账号N」稳定
		accounts[i] = PlanAccountUsage{Label: "账号" + strconv.Itoa(i+1), Status: listed.Status[i]}
		wg.Add(1)
		go func(i int, id int64) {
			defer wg.Done()
			url := fmt.Sprintf("%s"+sub2apiAdminQuotaPathFmt, siteBase, id)
			body, err := sub2apiGetRaw(ctx, client, url, adminKey)
			if err != nil {
				common.SysError(fmt.Sprintf("failed to fetch sub2api quota (channel %d, account %d): %v", ch.Id, id, err))
				return
			}
			quota, err := ParseSub2APIQuota(body, now)
			if err != nil {
				common.SysError(fmt.Sprintf("failed to parse sub2api quota (channel %d, account %d): %v", ch.Id, id, err))
				return
			}
			quota.Label, quota.Status = accounts[i].Label, accounts[i].Status
			mu.Lock()
			accounts[i] = quota
			succeeded++
			mu.Unlock()
		}(i, id)
	}
	wg.Wait()
	if succeeded == 0 {
		return nil, fmt.Errorf("Sub2API 账号额度查询失败")
	}

	usage := BuildSub2APIUsage(accounts, now)
	if data, err := common.Marshal(usage); err == nil {
		ch.UpdateUsageInfo(string(data))
	} else {
		common.SysError(fmt.Sprintf("failed to marshal sub2api usage (channel %d): %v", ch.Id, err))
	}
	return usage, nil
}

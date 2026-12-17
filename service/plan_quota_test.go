package service

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/types"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func strPtr(s string) *string { return &s }

func window(used float64, resetAt int64) *ZhipuUsageWindow {
	return &ZhipuUsageWindow{UsedPercent: used, ResetAt: resetAt}
}

func quotaTestContext(t *testing.T) *gin.Context {
	t.Helper()
	require.NoError(t, i18n.Init())
	gin.SetMode(gin.TestMode)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodGet, "/", nil)
	c.Request.Header.Set("Accept-Language", "zh-CN")
	return c
}

// ParseStoredPlanUsage：usage_info 为空/格式错误/未知 provider 时返回 nil，
// 智谱与 Sub2API 两种数据都能解析并归一出窗口。
func TestParseStoredPlanUsage(t *testing.T) {
	cases := []struct {
		name string
		raw  *string
		want *ZhipuUsageInfo // nil 表示解析失败
	}{
		{name: "nil 字段", raw: nil, want: nil},
		{name: "空字符串", raw: strPtr("  "), want: nil},
		{name: "非法 JSON", raw: strPtr("{not json"), want: nil},
		{name: "未知 provider", raw: strPtr(`{"provider":"openai"}`), want: nil},
		{
			name: "智谱数据",
			raw: strPtr(`{"provider":"zhipu","level":"Max","five_hour":{"used_percent":100,"reset_at":1733664000},"weekly":{"used_percent":61.4,"reset_at":1734182400},"updated_at":1733650000}`),
			want: &ZhipuUsageInfo{Provider: "zhipu", Level: "Max", UpdatedAt: 1733650000,
				FiveHour: window(100, 1733664000), Weekly: window(61.4, 1734182400)},
		},
		{
			name: "Sub2API 账号池数据",
			raw: strPtr(`{"provider":"sub2api","level":"plus","accounts":[{"label":"账号1","status":"active","limit_reached":false,"five_hour":{"used_percent":20,"reset_at":1733664000}}],"updated_at":1733650000}`),
			want: &ZhipuUsageInfo{Provider: "sub2api", Level: "plus", UpdatedAt: 1733650000, Accounts: []PlanAccountUsage{
				{Label: "账号1", Status: "active", FiveHour: window(20, 1733664000)},
			}},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseStoredPlanUsage(&model.Channel{UsageInfo: tc.raw})
			if tc.want == nil {
				assert.Nil(t, got)
				return
			}
			assert.Equal(t, tc.want, got)
		})
	}
}

// buildChannelQuotaStatus（不触发实时刷新）：按 id 升序分配脱敏编号，
// 状态与缓存用量原样透出。
func TestBuildChannelQuotaStatusNoLive(t *testing.T) {
	ch3 := &model.Channel{Id: 3, Status: common.ChannelStatusAutoDisabled}
	ch3.UsageInfo = strPtr(`{"provider":"zhipu","five_hour":{"used_percent":87.2,"reset_at":1733664000},"updated_at":1733650000}`)
	ch1 := &model.Channel{Id: 1, Status: common.ChannelStatusAutoDisabled}
	ch1.UsageInfo = strPtr(`{"provider":"zhipu","five_hour":{"used_percent":100,"reset_at":1733664000},"weekly":{"used_percent":100,"reset_at":1734182400},"updated_at":1733650000}`)

	statuses := buildChannelQuotaStatus(context.Background(), []*model.Channel{ch3, ch1}, func(ch *model.Channel, cached *ZhipuUsageInfo) bool {
		return false // 测试不触发实时刷新
	})

	require.Len(t, statuses, 2)
	// id 升序：1 → 渠道1，3 → 渠道2
	assert.Equal(t, "渠道1", statuses[0].Label)
	assert.Equal(t, common.ChannelStatusAutoDisabled, statuses[0].Status)
	require.NotNil(t, statuses[0].Usage)
	require.NotNil(t, statuses[0].Usage.FiveHour)
	assert.Equal(t, 100.0, statuses[0].Usage.FiveHour.UsedPercent)
	assert.Equal(t, "渠道2", statuses[1].Label)
	require.NotNil(t, statuses[1].Usage)
	assert.Nil(t, statuses[1].Usage.Weekly)
	assert.False(t, statuses[0].Stale)
	assert.False(t, statuses[1].Stale)
}

// planUsageExhausted：单账号渠道任一窗口用满即算；账号池要求全部账号用满。
func TestPlanUsageExhausted(t *testing.T) {
	assert.False(t, planUsageExhausted(&ZhipuUsageInfo{FiveHour: window(99, 0), Weekly: window(40, 0)}))
	assert.True(t, planUsageExhausted(&ZhipuUsageInfo{FiveHour: window(100, 0), Weekly: window(40, 0)}))
	assert.True(t, planUsageExhausted(&ZhipuUsageInfo{Weekly: window(100, 0)}))
	// 账号池：还有一个账号有剩余，不算耗尽
	assert.False(t, planUsageExhausted(&ZhipuUsageInfo{FiveHour: window(100, 0), Accounts: []PlanAccountUsage{
		{FiveHour: window(100, 0)},
		{FiveHour: window(30, 0)},
	}}))
	assert.True(t, planUsageExhausted(&ZhipuUsageInfo{FiveHour: window(100, 0), Accounts: []PlanAccountUsage{
		{FiveHour: window(100, 0)},
		{Weekly: window(100, 0)},
	}}))
}

// modelFamily：模型家族前缀，供额度消息的同家族回退匹配。
func TestModelFamily(t *testing.T) {
	assert.Equal(t, "glm", modelFamily("glm-5.3[1m]"))
	assert.Equal(t, "glm", modelFamily("GLM-5.4"))
	assert.Equal(t, "gpt", modelFamily("gpt-4o"))
	assert.Equal(t, "gpt", modelFamily("openrouter/gpt-4o-mini"), "去命名空间路径")
	assert.Equal(t, "deepseek", modelFamily("deepseek"), "无 - 时取整段")
	assert.Empty(t, modelFamily("  "))
	assert.Equal(t, "m", modelFamily("m-1"), "单字符家族")
}

// planQuotaModelNames：错误消息里的模型名匹配候选——原始名在前，
// 客户端带 [1m] 等上下文后缀请求时回退到基名（Claude Code 的 glm-5.3[1m]）。
func TestPlanQuotaModelNames(t *testing.T) {
	assert.Equal(t, []string{"glm-5.3"}, planQuotaModelNames("glm-5.3"), "基名无候选")
	assert.Equal(t, []string{"glm-5.3[1m]", "glm-5.3"}, planQuotaModelNames("glm-5.3[1m]"), "[1m] 后缀回退基名")
	assert.Equal(t, []string{"claude-x[64k]", "claude-x"}, planQuotaModelNames("claude-x[64k]"))
	assert.Equal(t, []string{"[1m]"}, planQuotaModelNames("[1m]"), "纯后缀不再剥离")
	assert.Equal(t, []string{"a[1m][2m]", "a[1m]"}, planQuotaModelNames("a[1m][2m]"), "只剥末尾一段")
}

// FormatPlanQuotaCountdown：重置时间倒计时的人性化格式。
func TestFormatPlanQuotaCountdown(t *testing.T) {
	now := time.Now()
	cases := []struct {
		name    string
		resetAt time.Time
		want    string
	}{
		{"已过期", now.Add(-time.Minute), "<1m"},
		{"不足一分钟", now.Add(30 * time.Second), "<1m"},
		{"整分钟", now.Add(5 * time.Minute), "5m"},
		{"小时+分钟", now.Add(103 * time.Minute), "1h43m"},
		{"整天+小时", now.Add(84 * time.Hour), "3d12h"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, FormatPlanQuotaCountdown(tc.resetAt.Unix()))
		})
	}
}

// formatPlanQuotaResetTime：当天只显示时分，跨天显示 月-日 时分。
func TestFormatPlanQuotaResetTime(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.Local)
	assert.Equal(t, "14:23", formatPlanQuotaResetTime(time.Date(2026, 12, 9, 14, 23, 0, 0, time.Local).Unix(), now))
	assert.Equal(t, "12-12 03:05", formatPlanQuotaResetTime(time.Date(2026, 12, 12, 3, 5, 0, 0, time.Local).Unix(), now))
	assert.Equal(t, "01-02 09:00", formatPlanQuotaResetTime(time.Date(2027, 1, 2, 9, 0, 0, 0, time.Local).Unix(), now))
}

// formatPlanQuotaLine：渠道行 + 多账号时的缩进明细行；nil 用量显示未知且不 panic。
func TestFormatPlanQuotaLine(t *testing.T) {
	c := quotaTestContext(t)
	resetAt := time.Now().Add(time.Hour).Unix()
	usage := &ZhipuUsageInfo{FiveHour: window(100, resetAt), Accounts: []PlanAccountUsage{
		{Label: "账号1", Status: "active", FiveHour: window(100, resetAt)},
		{Label: "账号2", Status: "error"},
	}}
	lines := formatPlanQuotaLine(c, "渠道1", usage, false, "")
	require.Len(t, lines, 3)
	assert.Contains(t, lines[0], "渠道1：5小时窗口 100% 已用")
	assert.Contains(t, lines[1], "账号1：5小时窗口 100% 已用")
	assert.Contains(t, lines[2], "账号2：额度状态未知（账号状态：error）")

	unknown := formatPlanQuotaLine(c, "渠道2", nil, false, "")
	require.Len(t, unknown, 1)
	assert.Equal(t, "渠道2：额度状态未知", unknown[0])
}

// IsSub2APIPoolUnavailableError：认 429/503 上的账号池无可用账号 / 额度耗尽，
// 覆盖真实 Sub2API 的全部耗尽形态，并排除 RPM / 网关队列满等瞬时限流。
func TestIsSub2APIPoolUnavailableError(t *testing.T) {
	poolErr := func(status int, message, errType string) *types.NewAPIError {
		return types.WithOpenAIError(types.OpenAIError{Message: message, Type: errType}, status)
	}
	// 真实 Sub2API 耗尽形态（源码 gateway_handler.go / billing_error_details）
	assert.True(t, IsSub2APIPoolUnavailableError(poolErr(503, "No available accounts", "api_error")), "账号池空")
	assert.True(t, IsSub2APIPoolUnavailableError(poolErr(503, "No available accounts: all candidates rejected by group profit control", "api_error")), "带原因的账号池空")
	assert.True(t, IsSub2APIPoolUnavailableError(poolErr(429, "All available accounts are currently rate-limited. Please retry later.", "rate_limit_error")), "全账号限流(responses 路径)")
	assert.True(t, IsSub2APIPoolUnavailableError(poolErr(429, "Upstream rate limit exceeded, please retry later", "rate_limit_error")), "上游限流汇总(chat 路径)")
	assert.True(t, IsSub2APIPoolUnavailableError(poolErr(429, "api key 5小时限额已用完", "rate_limit_error")), "API Key 限额(中文)")
	assert.True(t, IsSub2APIPoolUnavailableError(poolErr(429, "Daily usage quota exhausted for this platform.", "rate_limit_error")), "用户平台额度耗尽")
	assert.True(t, IsSub2APIPoolUnavailableError(poolErr(429, "The usage limit has been reached", "usage_limit_reached")), "旧版/上游透传")
	// code 字段命中(rate_limit_exceeded)
	assert.True(t, IsSub2APIPoolUnavailableError(types.WithOpenAIError(types.OpenAIError{Message: "限流", Type: "rate_limit_error", Code: "rate_limit_exceeded"}, 429)), "code=rate_limit_exceeded")

	// 瞬时限流:不该停用渠道、不该出额度卡片
	assert.False(t, IsSub2APIPoolUnavailableError(poolErr(429, "Too many pending requests, please retry later", "rate_limit_error")), "网关队列满")
	assert.False(t, IsSub2APIPoolUnavailableError(types.WithOpenAIError(types.OpenAIError{Message: "限流", Type: "rate_limit_error", Code: "gateway_queue_full"}, 429)), "code=gateway_queue_full")
	assert.False(t, IsSub2APIPoolUnavailableError(poolErr(429, "group requests-per-minute limit exceeded", "rate_limit_error")), "分组 RPM")
	assert.False(t, IsSub2APIPoolUnavailableError(poolErr(429, "user requests-per-minute limit exceeded", "rate_limit_error")), "用户 RPM")

	// 其他不相关错误
	assert.False(t, IsSub2APIPoolUnavailableError(poolErr(503, "upstream connect error", "api_error")))
	assert.False(t, IsSub2APIPoolUnavailableError(poolErr(500, "No available accounts", "api_error")))
	assert.False(t, IsSub2APIPoolUnavailableError(poolErr(400, "usage limit is invalid", "invalid_request_error")))
	assert.False(t, IsSub2APIPoolUnavailableError(nil))

	// Claude 形态(/v1/messages):type=rate_limit_error 也认,瞬时消息仍排除
	claudeErr := func(status int, message, errType string) *types.NewAPIError {
		return types.WithClaudeError(types.ClaudeError{Type: errType, Message: message}, status)
	}
	assert.True(t, IsSub2APIPoolUnavailableError(claudeErr(429, "Upstream rate limit exceeded, please retry later", "rate_limit_error")), "Claude 上游限流")
	assert.False(t, IsSub2APIPoolUnavailableError(claudeErr(429, "Too many pending requests, please retry later", "rate_limit_error")), "Claude 队列满")
}

// IsSub2APIQuotaChannel：只有配置了 Sub2API 管理密钥的渠道才按账号池读取用量。
func TestIsSub2APIQuotaChannel(t *testing.T) {
	assert.False(t, IsSub2APIQuotaChannel(nil))
	assert.False(t, IsSub2APIQuotaChannel(&model.Channel{}))
	assert.False(t, IsSub2APIQuotaChannel(&model.Channel{Setting: strPtr(`{"proxy":""}`)}))
	assert.True(t, IsSub2APIQuotaChannel(&model.Channel{Setting: strPtr(`{"sub2api_admin_key":"adm_secret"}`)}))
}

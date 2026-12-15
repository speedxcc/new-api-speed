package service

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSub2APISiteBase(t *testing.T) {
	cases := map[string]string{
		"https://sub.example.com":       "https://sub.example.com",
		"https://sub.example.com/":      "https://sub.example.com",
		"https://sub.example.com/v1":    "https://sub.example.com",
		"https://sub.example.com/v1/":   "https://sub.example.com",
		"https://example.com/sub/v1":    "https://example.com/sub",
		"https://example.com/sub":       "https://example.com/sub",
		"http://127.0.0.1:8080/v1/chat": "http://127.0.0.1:8080/v1/chat",
		"":                              "",
	}
	for input, want := range cases {
		assert.Equal(t, want, Sub2APISiteBase(input), "input=%q", input)
	}
}

// ParseSub2APIAccountPage：解析 data.items / data.total，跳过非法 id；业务错误码报错。
func TestParseSub2APIAccountPage(t *testing.T) {
	body := []byte(`{"code":0,"message":"success","data":{"items":[{"id":3,"status":"active"},{"id":0},{"id":1,"status":"error"}],"total":2,"page":1}}`)
	page, err := ParseSub2APIAccountPage(body)
	require.NoError(t, err)
	assert.Equal(t, []int64{3, 1}, page.IDs)
	assert.Equal(t, []string{"active", "error"}, page.Status)
	assert.Equal(t, 2, page.Total)

	_, err = ParseSub2APIAccountPage([]byte(`{"code":401,"message":"invalid admin api key","data":null}`))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "invalid admin api key")

	// 真实 Sub2API 管理密钥鉴权错误是字符串业务码
	_, err = ParseSub2APIAccountPage([]byte(`{"code":"FORBIDDEN","message":"管理密钥未获此操作权限"}`))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "FORBIDDEN")
	assert.Contains(t, err.Error(), "管理密钥未获此操作权限")

	_, err = ParseSub2APIAccountPage([]byte(`<html>bad gateway</html>`))
	require.Error(t, err)
}

// ParseSub2APIQuota：窗口按 limit_window_seconds 归入 5小时/每周，
// 重置时间优先 reset_at，缺失时用 reset_after_seconds 推算。
func TestParseSub2APIQuota(t *testing.T) {
	now := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
	body := []byte(`{"code":0,"message":"success","data":{"plan_type":"plus","rate_limit":{"allowed":false,"limit_reached":true,
		"primary_window":{"used_percent":100,"limit_window_seconds":300,"reset_after_seconds":3600,"reset_at":1796906400},
		"secondary_window":{"used_percent":61.5,"limit_window_seconds":604800,"reset_after_seconds":500000,"reset_at":0},
		"fetched_at":1796902800}}}`)
	account, err := ParseSub2APIQuota(body, now)
	require.NoError(t, err)
	assert.Equal(t, "plus", account.PlanType)
	assert.True(t, account.LimitReached)
	require.NotNil(t, account.FiveHour)
	assert.Equal(t, 100.0, account.FiveHour.UsedPercent)
	assert.Equal(t, int64(1796906400), account.FiveHour.ResetAt, "reset_at 为 unix 秒")
	require.NotNil(t, account.Weekly)
	assert.Equal(t, 61.5, account.Weekly.UsedPercent)
	assert.Equal(t, now.Add(500000*time.Second).Unix(), account.Weekly.ResetAt, "reset_at 缺失时用 reset_after_seconds 推算")

	_, err = ParseSub2APIQuota([]byte(`{"code":502,"message":"upstream returned 500","data":null}`), now)
	require.Error(t, err)

	_, err = ParseSub2APIQuota([]byte(`{"code":"INVALID_ADMIN_KEY","message":"Invalid admin API key"}`), now)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "Invalid admin API key")
}

// sub2apiCodeText：数值 0 / 字符串 "0" / 缺失视为成功，其余为业务错误码。
func TestSub2APICodeText(t *testing.T) {
	assert.Empty(t, sub2apiCodeText(nil))
	assert.Empty(t, sub2apiCodeText(json.RawMessage(`null`)))
	assert.Empty(t, sub2apiCodeText(json.RawMessage(`0`)))
	assert.Empty(t, sub2apiCodeText(json.RawMessage(`"0"`)))
	assert.Equal(t, "401", sub2apiCodeText(json.RawMessage(`401`)))
	assert.Equal(t, "FORBIDDEN", sub2apiCodeText(json.RawMessage(`"FORBIDDEN"`)))
}

// ParseSub2APIQuota 的 reset_at 兼容毫秒时间戳；返回顺序颠倒时仍按窗口长度归类。
func TestParseSub2APIQuotaWindowOrderAndMillis(t *testing.T) {
	now := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
	body := []byte(`{"code":0,"data":{"plan_type":"pro","rate_limit":{"allowed":true,"limit_reached":false,
		"primary_window":{"used_percent":40,"limit_window_seconds":604800,"reset_at":1796910000000},
		"secondary_window":{"used_percent":10,"limit_window_seconds":300,"reset_at":1796904600}}}}`)
	account, err := ParseSub2APIQuota(body, now)
	require.NoError(t, err)
	require.NotNil(t, account.FiveHour)
	assert.Equal(t, 10.0, account.FiveHour.UsedPercent, "300 秒的窗口是 5小时窗口")
	require.NotNil(t, account.Weekly)
	assert.Equal(t, 40.0, account.Weekly.UsedPercent, "10080 秒的窗口是每周窗口")
	assert.Equal(t, int64(1796910000), account.Weekly.ResetAt, "毫秒时间戳归一成秒")
}

// BuildSub2APIUsage：汇总取池内最可用账号，Level 为套餐类型去重集合。
func TestBuildSub2APIUsage(t *testing.T) {
	now := time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC)
	accounts := []PlanAccountUsage{
		{Label: "账号1", Status: "active", PlanType: "pro", FiveHour: window(100, 1000), Weekly: window(20, 9000)},
		{Label: "账号2", Status: "active", PlanType: "plus", FiveHour: window(30, 2000), Weekly: window(90, 8000)},
		{Label: "账号3", Status: "active", PlanType: "plus", FiveHour: window(50, 1500)},
		{Label: "账号4", Status: "error"},
	}
	usage := BuildSub2APIUsage(accounts, now)
	assert.Equal(t, "sub2api", usage.Provider)
	assert.Equal(t, now.Unix(), usage.UpdatedAt)
	assert.Equal(t, "plus/pro", usage.Level)
	require.NotNil(t, usage.FiveHour)
	assert.Equal(t, 30.0, usage.FiveHour.UsedPercent, "取 5小时窗口用量最低的账号")
	assert.Equal(t, int64(2000), usage.FiveHour.ResetAt)
	require.Len(t, usage.Accounts, 4, "逐账号明细原样保留")

	// 全部用满：仍是确定的汇总值，不会 panic
	exhausted := BuildSub2APIUsage([]PlanAccountUsage{
		{Label: "账号1", FiveHour: window(100, 1000)},
		{Label: "账号2", FiveHour: window(100, 500)},
	}, now)
	require.NotNil(t, exhausted.FiveHour)
	assert.Equal(t, int64(500), exhausted.FiveHour.ResetAt, "用量相同时先重置的排前")

	// 额度未知的账号排在有剩余额度之后、用满之前
	mixed := BuildSub2APIUsage([]PlanAccountUsage{
		{Label: "账号1", FiveHour: window(100, 1000)},
		{Label: "账号2"},
	}, now)
	assert.Nil(t, mixed.FiveHour, "未知账号比用满账号更可用")
}

// Sub2APIPoolExhausted：全部账号用满才算；有剩余或额度未知都不算。
func TestSub2APIPoolExhausted(t *testing.T) {
	assert.False(t, Sub2APIPoolExhausted(nil))
	assert.False(t, Sub2APIPoolExhausted(&ZhipuUsageInfo{FiveHour: window(100, 0)}), "没有账号明细")
	assert.True(t, Sub2APIPoolExhausted(&ZhipuUsageInfo{Accounts: []PlanAccountUsage{
		{FiveHour: window(100, 0)},
		{Weekly: window(100, 0)},
		{LimitReached: true, FiveHour: window(80, 0)},
	}}))
	assert.False(t, Sub2APIPoolExhausted(&ZhipuUsageInfo{Accounts: []PlanAccountUsage{
		{FiveHour: window(100, 0)},
		{FiveHour: window(99, 0)},
	}}))
	assert.False(t, Sub2APIPoolExhausted(&ZhipuUsageInfo{Accounts: []PlanAccountUsage{
		{FiveHour: window(100, 0)},
		{},
	}}), "额度未知的账号不算耗尽")
}

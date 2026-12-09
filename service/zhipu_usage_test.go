package service

import (
	"encoding/json"
	"testing"
	"time"
)

// buildQuotaBody 构造智谱 quota/limit 响应体（unix 毫秒重置时间）
func buildQuotaBody(level string, limits []map[string]any) []byte {
	data, _ := json.Marshal(map[string]any{
		"code":    200,
		"msg":     "success",
		"success": true,
		"data": map[string]any{
			"level":  level,
			"limits": limits,
		},
	})
	return data
}

func tokenLimit(percent float64, resetAt time.Time) map[string]any {
	return map[string]any{
		"type":          "TOKENS_LIMIT",
		"percentage":    percent,
		"nextResetTime": resetAt.UnixMilli(),
	}
}

// Max 套餐：两个窗口都有重置时间，5 小时窗口重置更快。
func TestParseZhipuUsageMaxPlan(t *testing.T) {
	now := time.Now()
	body := buildQuotaBody("Max", []map[string]any{
		tokenLimit(29, now.Add(71*time.Minute)),
		tokenLimit(38, now.Add(140*time.Hour)),
	})
	info, err := ParseZhipuUsage(body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if info.FiveHour == nil || info.Weekly == nil {
		t.Fatalf("窗口缺失: %+v", info)
	}
	if info.FiveHour.UsedPercent != 29 {
		t.Errorf("5小时窗口应为 29%%, 实际 %.0f%%", info.FiveHour.UsedPercent)
	}
	if info.Weekly.UsedPercent != 38 {
		t.Errorf("每周窗口应为 38%%, 实际 %.0f%%", info.Weekly.UsedPercent)
	}
}

// Lite 套餐：5 小时窗口 nextResetTime 为 null（实际场景），只有周窗口带重置时间。
// 修复前按重置时间排序会把周窗口错认成 5 小时窗口。
func TestParseZhipuUsageLitePlanNullReset(t *testing.T) {
	now := time.Now()
	body := buildQuotaBody("Lite", []map[string]any{
		{
			"type":          "TOKENS_LIMIT",
			"percentage":    0,
			"nextResetTime": nil,
		},
		tokenLimit(61, now.Add(67*time.Hour)),
	})
	info, err := ParseZhipuUsage(body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if info.FiveHour == nil || info.Weekly == nil {
		t.Fatalf("窗口缺失: %+v", info)
	}
	if info.FiveHour.ResetAt != 0 || info.FiveHour.UsedPercent != 0 {
		t.Errorf("5小时窗口应为 0%%/无重置, 实际 %.0f%%/%d", info.FiveHour.UsedPercent, info.FiveHour.ResetAt)
	}
	if info.Weekly.UsedPercent != 61 || info.Weekly.ResetAt == 0 {
		t.Errorf("每周窗口应为 61%%/带重置时间, 实际 %.0f%%/%d", info.Weekly.UsedPercent, info.Weekly.ResetAt)
	}
}

// 周窗口快重置（剩余不足 5 小时）时不能和 5 小时窗口混淆。
func TestParseZhipuUsageWeeklyAlmostReset(t *testing.T) {
	now := time.Now()
	body := buildQuotaBody("Max", []map[string]any{
		tokenLimit(50, now.Add(3*time.Hour)),
		tokenLimit(97, now.Add(20*time.Minute)),
	})
	info, err := ParseZhipuUsage(body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if info.FiveHour.UsedPercent != 50 {
		t.Errorf("5小时窗口应为 50%%, 实际 %.0f%%", info.FiveHour.UsedPercent)
	}
	if info.Weekly.UsedPercent != 97 {
		t.Errorf("每周窗口应为 97%%, 实际 %.0f%%", info.Weekly.UsedPercent)
	}
}

// 只有单个窗口（如仅周配额的套餐）也不应错位。
func TestParseZhipuUsageSingleWindow(t *testing.T) {
	now := time.Now()
	body := buildQuotaBody("Lite", []map[string]any{
		tokenLimit(61, now.Add(67*time.Hour)),
	})
	info, err := ParseZhipuUsage(body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if info.FiveHour != nil {
		t.Errorf("不应存在 5小时窗口: %+v", info.FiveHour)
	}
	if info.Weekly == nil || info.Weekly.UsedPercent != 61 {
		t.Errorf("每周窗口应为 61%%, 实际 %+v", info.Weekly)
	}
}

// MCP 月次数归一化冒烟。
func TestParseZhipuUsageMcpMonthly(t *testing.T) {
	now := time.Now()
	body := buildQuotaBody("Max", []map[string]any{
		tokenLimit(10, now.Add(time.Hour)),
		tokenLimit(20, now.Add(100*time.Hour)),
		{
			"type":          "TIME_LIMIT",
			"percentage":    0,
			"nextResetTime": nil,
			"usage":         500,
			"currentValue":  120,
		},
	})
	info, err := ParseZhipuUsage(body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if info.McpMonthly == nil || info.McpMonthly.Used != 120 || info.McpMonthly.Total != 500 {
		t.Errorf("MCP 月次数解析错误: %+v", info.McpMonthly)
	}
	if info.Level != "Max" {
		t.Errorf("等级解析错误: %s", info.Level)
	}
}

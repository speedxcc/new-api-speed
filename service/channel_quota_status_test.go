package service

import (
	"context"
	"testing"

	"github.com/QuantumNous/new-api/model"
)

// ParseStoredZhipuUsage：usage_info 为空/格式错误/非智谱数据时返回 nil，
// 合法数据解析出 5 小时与每周窗口。
func TestParseStoredZhipuUsage(t *testing.T) {
	cases := []struct {
		name string
		raw  *string
		want bool // 是否解析成功
	}{
		{"nil 字段", nil, false},
		{"空字符串", strPtr("  "), false},
		{"非法 JSON", strPtr("{not json"), false},
		{"非智谱 provider", strPtr(`{"provider":"openai"}`), false},
		{
			"完整智谱数据",
			strPtr(`{"provider":"zhipu","level":"Max","five_hour":{"used_percent":100,"reset_at":1733664000},"weekly":{"used_percent":61.4,"reset_at":1734182400},"updated_at":1733650000}`),
			true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ch := &model.Channel{UsageInfo: tc.raw}
			got := ParseStoredZhipuUsage(ch)
			if tc.want && got == nil {
				t.Fatalf("期望解析成功，得到 nil")
			}
			if !tc.want && got != nil {
				t.Fatalf("期望 nil，得到 %+v", got)
			}
			if tc.want {
				if got.FiveHour == nil || got.FiveHour.UsedPercent != 100 {
					t.Errorf("five_hour 解析错误: %+v", got.FiveHour)
				}
				if got.Weekly == nil || got.Weekly.UsedPercent != 61.4 {
					t.Errorf("weekly 解析错误: %+v", got.Weekly)
				}
				if got.Level != "Max" {
					t.Errorf("level 解析错误: %s", got.Level)
				}
			}
		})
	}
}

// buildChannelQuotaStatus（不触发实时刷新）：按 id 升序分配脱敏编号，
// 状态与缓存用量原样透出。
func TestBuildChannelQuotaStatusNoLive(t *testing.T) {
	ch3 := &model.Channel{Id: 3, Status: 3}
	ch3.UsageInfo = strPtr(`{"provider":"zhipu","five_hour":{"used_percent":87.2,"reset_at":1733664000},"updated_at":1733650000}`)
	ch1 := &model.Channel{Id: 1, Status: 3}
	ch1.UsageInfo = strPtr(`{"provider":"zhipu","five_hour":{"used_percent":100,"reset_at":1733664000},"weekly":{"used_percent":100,"reset_at":1734182400},"updated_at":1733650000}`)

	statuses := buildChannelQuotaStatus(context.Background(), []*model.Channel{ch3, ch1}, func(ch *model.Channel, cached *ZhipuUsageInfo) bool {
		return false // 测试不触发实时刷新
	})

	if len(statuses) != 2 {
		t.Fatalf("期望 2 个渠道状态，得到 %d", len(statuses))
	}
	// id 升序：1 → 渠道1，3 → 渠道2
	if statuses[0].Label != "渠道1" || statuses[0].Status != 3 {
		t.Errorf("渠道1 状态错误: %+v", statuses[0])
	}
	if statuses[1].Label != "渠道2" {
		t.Errorf("渠道2 编号错误: %s", statuses[1].Label)
	}
	if statuses[0].Usage == nil || statuses[0].Usage.FiveHour == nil || statuses[0].Usage.FiveHour.UsedPercent != 100 {
		t.Errorf("渠道1 用量解析错误: %+v", statuses[0].Usage)
	}
	if statuses[1].Usage == nil || statuses[1].Usage.Weekly != nil {
		t.Errorf("渠道2 用量解析错误: %+v", statuses[1].Usage)
	}
	for _, s := range statuses {
		if s.Stale {
			t.Errorf("未触发实时刷新时不应标记 Stale: %+v", s)
		}
	}
}

func strPtr(s string) *string { return &s }

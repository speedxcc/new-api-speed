package middleware

import (
	"testing"
	"time"
)

// formatQuotaCountdown：重置时间倒计时的人性化格式。
func TestFormatQuotaCountdown(t *testing.T) {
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
			got := formatQuotaCountdown(tc.resetAt.Unix())
			if got != tc.want {
				t.Errorf("formatQuotaCountdown(%v) = %q, want %q", tc.resetAt, got, tc.want)
			}
		})
	}
}

// formatQuotaResetTime：当天只显示时分，跨天显示 月-日 时分。
func TestFormatQuotaResetTime(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.Local)
	cases := []struct {
		name    string
		resetAt time.Time
		want    string
	}{
		{"当天", time.Date(2026, 12, 9, 14, 23, 0, 0, time.Local), "14:23"},
		{"跨天", time.Date(2026, 12, 12, 3, 5, 0, 0, time.Local), "12-12 03:05"},
		{"跨月", time.Date(2027, 1, 2, 9, 0, 0, 0, time.Local), "01-02 09:00"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := formatQuotaResetTime(tc.resetAt.Unix(), now)
			if got != tc.want {
				t.Errorf("formatQuotaResetTime(%v) = %q, want %q", tc.resetAt, got, tc.want)
			}
		})
	}
}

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

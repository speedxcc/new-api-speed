package service

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
)

// 分组渠道套餐额度状态：面向普通用户/客户端的脱敏视图。
// 场景：GLM 套餐渠道因 5 小时/每周额度限制被自动禁用后，用户需要知道
// 每个渠道用了多少、什么时候恢复。渠道名不直接暴露，按 id 升序编号（渠道1/渠道2…）。

// ChannelQuotaStatus 单个渠道的额度状态（脱敏）
type ChannelQuotaStatus struct {
	Label  string          `json:"label"`           // 脱敏名：渠道1 / 渠道2…
	Status int             `json:"status"`          // 渠道状态：1 启用 2 手动禁用 3 自动禁用
	Usage  *ZhipuUsageInfo `json:"usage,omitempty"` // 套餐用量（nil=未知）
	Stale  bool            `json:"stale"`           // true=实时刷新失败，Usage 是缓存数据
}

const (
	zhipuUsageLiveRefreshInterval = 1 * time.Minute     // 同一渠道两次实时刷新的最小间隔
	zhipuUsageLiveTimeout         = 5 * time.Second     // 单渠道实时刷新超时
	zhipuUsageCacheStaleAfter     = 5 * time.Minute     // 缓存超过该时长才触发面板实时刷新
)

// zhipuUsageLiveRefreshAt 记录每个渠道最近一次实时刷新尝试的时间（unix 秒）。
// 自动禁用期间的错误响应、面板轮询都可能触发刷新，按渠道限流避免打爆智谱官方接口。
var zhipuUsageLiveRefreshAt sync.Map

// GetDisabledGroupQuotaStatus 查询分组+模型下所有"自动禁用"的智谱套餐渠道，
// 并实时刷新用量（并行，失败回退缓存）。用于"无可用渠道"错误消息。
// 返回空切片表示该分组+模型下没有自动禁用的智谱渠道（错误消息保持原样）。
func GetDisabledGroupQuotaStatus(ctx context.Context, group, modelName string) []ChannelQuotaStatus {
	channelIds, err := model.GetChannelIdsByGroupModel(group, modelName)
	if err != nil {
		common.SysError(fmt.Sprintf("failed to query abilities for quota status: %v", err))
		return nil
	}
	if len(channelIds) == 0 {
		return nil
	}
	channels, err := model.GetChannelsByIds(channelIds)
	if err != nil {
		common.SysError(fmt.Sprintf("failed to load channels for quota status: %v", err))
		return nil
	}
	var disabled []*model.Channel
	for _, ch := range channels {
		if ch.Status == common.ChannelStatusAutoDisabled && IsZhipuUsageChannel(ch) {
			disabled = append(disabled, ch)
		}
	}
	if len(disabled) == 0 {
		return nil
	}
	// 错误场景数据要准确：始终尝试实时刷新（内部有按渠道限流）
	return buildChannelQuotaStatus(ctx, disabled, func(ch *model.Channel, cached *ZhipuUsageInfo) bool {
		return true
	})
}

// GetGroupQuotaOverview 查询分组下所有智谱套餐渠道的额度状态（不限渠道状态），
// 缓存过期时才实时刷新。用于用户概览面板。
func GetGroupQuotaOverview(ctx context.Context, channels []*model.Channel) []ChannelQuotaStatus {
	var zhipuChannels []*model.Channel
	for _, ch := range channels {
		if IsZhipuUsageChannel(ch) {
			zhipuChannels = append(zhipuChannels, ch)
		}
	}
	if len(zhipuChannels) == 0 {
		return []ChannelQuotaStatus{}
	}
	return buildChannelQuotaStatus(ctx, zhipuChannels, func(ch *model.Channel, cached *ZhipuUsageInfo) bool {
		if cached == nil {
			return true
		}
		return time.Since(time.Unix(cached.UpdatedAt, 0)) > zhipuUsageCacheStaleAfter
	})
}

// buildChannelQuotaStatus 把渠道列表转成脱敏额度状态；needLive 决定每个渠道是否实时刷新。
// 实时刷新按渠道并行执行，单个失败仅降级为缓存数据（Stale=true），不阻塞其他渠道。
func buildChannelQuotaStatus(ctx context.Context, channels []*model.Channel, needLive func(ch *model.Channel, cached *ZhipuUsageInfo) bool) []ChannelQuotaStatus {
	// 按 id 升序，保证"渠道N"编号稳定
	sorted := make([]*model.Channel, len(channels))
	copy(sorted, channels)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Id < sorted[j].Id })

	statuses := make([]ChannelQuotaStatus, len(sorted))
	var wg sync.WaitGroup
	for i, ch := range sorted {
		cached := ParseStoredZhipuUsage(ch)
		statuses[i] = ChannelQuotaStatus{
			Label:  "渠道" + strconv.Itoa(i+1),
			Status: ch.Status,
			Usage:  cached,
		}
		if !needLive(ch, cached) {
			continue
		}
		if !shouldLiveRefreshZhipuUsage(ch.Id) {
			// 刚刷新过（<1min），缓存视为新鲜
			continue
		}
		wg.Add(1)
		go func(idx int, channel *model.Channel) {
			defer wg.Done()
			liveCtx, cancel := context.WithTimeout(ctx, zhipuUsageLiveTimeout)
			defer cancel()
			usage, err := RefreshZhipuUsageLive(liveCtx, channel)
			if err != nil {
				// 刷新失败：保留缓存数据并标记 Stale
				statuses[idx].Stale = statuses[idx].Usage != nil
				return
			}
			statuses[idx].Usage = usage
			statuses[idx].Stale = false
		}(i, ch)
	}
	wg.Wait()
	return statuses
}

// shouldLiveRefreshZhipuUsage 按渠道限流：距上次刷新尝试不足 interval 则跳过。
func shouldLiveRefreshZhipuUsage(channelId int) bool {
	now := time.Now().Unix()
	if last, ok := zhipuUsageLiveRefreshAt.Load(channelId); ok {
		if now-last.(int64) < int64(zhipuUsageLiveRefreshInterval/time.Second) {
			return false
		}
	}
	zhipuUsageLiveRefreshAt.Store(channelId, now)
	return true
}

// ParseStoredZhipuUsage 解析渠道 usage_info 字段里持久化的套餐用量，无数据或格式错误返回 nil。
func ParseStoredZhipuUsage(ch *model.Channel) *ZhipuUsageInfo {
	if ch.UsageInfo == nil {
		return nil
	}
	raw := strings.TrimSpace(*ch.UsageInfo)
	if raw == "" {
		return nil
	}
	var info ZhipuUsageInfo
	if err := json.Unmarshal([]byte(raw), &info); err != nil {
		return nil
	}
	if info.Provider != "zhipu" {
		return nil
	}
	return &info
}

// RefreshZhipuUsageLive 实时查询智谱官方套餐用量并持久化到渠道 usage_info。
// 供错误消息、用户面板共用；任何失败都返回 err，由调用方决定降级策略。
func RefreshZhipuUsageLive(ctx context.Context, ch *model.Channel) (*ZhipuUsageInfo, error) {
	if ch.ChannelInfo.IsMultiKey {
		// 多密钥渠道 key 是密钥池，无法指定单一密钥查询官方套餐
		return nil, fmt.Errorf("多密钥渠道不支持用量查询")
	}
	client, err := GetHttpClientWithProxy(ch.GetSetting().Proxy)
	if err != nil {
		return nil, err
	}
	monitorURL := ResolveZhipuMonitorURL(ch.GetBaseURL())
	statusCode, body, err := FetchZhipuUsage(ctx, client, monitorURL, strings.TrimSpace(ch.Key))
	if err != nil {
		return nil, err
	}
	if statusCode < 200 || statusCode >= 300 {
		common.SysError(fmt.Sprintf("zhipu usage upstream status (channel %d): %d", ch.Id, statusCode))
		return nil, fmt.Errorf("智谱接口返回错误: %d %s", statusCode, ZhipuUpstreamErrorMessage(body))
	}
	usage, err := ParseZhipuUsage(body)
	if err != nil {
		common.SysError(fmt.Sprintf("failed to parse zhipu usage (channel %d): %v", ch.Id, err))
		return nil, err
	}
	if data, err := common.Marshal(usage); err == nil {
		ch.UpdateUsageInfo(string(data))
	} else {
		common.SysError(fmt.Sprintf("failed to marshal zhipu usage (channel %d): %v", ch.Id, err))
	}
	return usage, nil
}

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
	"github.com/QuantumNous/new-api/setting/ratio_setting"
)

// 分组渠道套餐额度状态：面向普通用户/客户端的脱敏视图。
// 场景：GLM 套餐渠道因 5 小时/每周额度限制被自动禁用后，用户需要知道
// 每个渠道用了多少、什么时候恢复。渠道名不直接暴露，按 id 升序编号（渠道1/渠道2…）。
// Sub2API 渠道同理，只是背后是多个 ChatGPT 账号的账号池。

// ChannelQuotaStatus 单个渠道的额度状态（脱敏）
type ChannelQuotaStatus struct {
	Label  string          `json:"label"`           // 脱敏名：渠道1 / 渠道2…
	Status int             `json:"status"`          // 渠道状态：1 启用 2 手动禁用 3 自动禁用
	Usage  *ZhipuUsageInfo `json:"usage,omitempty"` // 套餐用量（nil=未知）
	Stale  bool            `json:"stale"`           // true=实时刷新失败，Usage 是缓存数据
}

const (
	planUsageLiveRefreshInterval = 1 * time.Minute // 同一渠道两次实时刷新的最小间隔
	planUsageCacheStaleAfter     = 5 * time.Minute // 缓存超过该时长才触发面板实时刷新

	zhipuUsageLiveTimeout     = 5 * time.Second  // 智谱：一次接口调用
	sub2apiUsageLiveTimeout   = 15 * time.Second // Sub2API：账号列表 + 并行逐账号查询
	planUsageInRequestTimeout = 6 * time.Second  // 请求路径（错误消息）里的刷新预算，超时回退缓存
)

var (
	// planUsageLiveRefreshAt 记录每个渠道最近一次实时刷新尝试的时间（unix 秒）。
	// 自动禁用期间的错误响应、面板轮询都可能触发刷新，按渠道限流避免打爆上游接口。
	planUsageLiveRefreshAt sync.Map
	// planUsageLatest 记录每个渠道最近一次成功刷新的用量。usage_info 只写数据库，
	// 渠道内存缓存里的副本可能落后，请求路径里的错误消息从这里取最新值。
	planUsageLatest sync.Map
)

// GetDisabledGroupQuotaStatus 查询分组+模型下所有"自动禁用且额度已用满（或未知）"的
// 套餐渠道，并实时刷新用量（并行，失败回退缓存）。用于"无可用渠道"错误消息。
// 返回空切片表示没有这样的渠道（错误消息保持原样）。
func GetDisabledGroupQuotaStatus(ctx context.Context, group, modelName string) []ChannelQuotaStatus {
	channelIds := planQuotaChannelIds(group, modelName)
	if channelIds == nil {
		// 模型名（含归一化候选）都匹配不到渠道时，按模型家族回退：分组下配置了
		// 同家族模型的套餐渠道也算数。客户端换任意 glm-*/claude-* 变体请求时，
		// 仍能看到额度耗尽的恢复时间；跨家族（glm 分组请求 gpt-*）不误报。
		channelIds = planQuotaFamilyChannelIds(group, modelName)
		if channelIds == nil {
			return nil
		}
	}
	return buildDisabledGroupQuotaStatus(ctx, group, channelIds)
}

// planQuotaFamilyChannelIds 分组级家族回退：返回配置了与请求模型同家族
// （家族前缀相同，如 glm-5.3[1m] 与 glm-5.4 同为 glm）模型的渠道 id。
func planQuotaFamilyChannelIds(group, modelName string) []int {
	family := modelFamily(modelName)
	if family == "" {
		return nil
	}
	channels, err := model.GetChannelsByGroup(group)
	if err != nil {
		common.SysError(fmt.Sprintf("failed to load group channels for quota status: %v", err))
		return nil
	}
	var ids []int
	for _, ch := range channels {
		if !IsPlanUsageChannel(ch) || ch.Status != common.ChannelStatusAutoDisabled {
			continue
		}
		for _, m := range ch.GetModels() {
			if modelFamily(m) == family {
				ids = append(ids, ch.Id)
				break
			}
		}
	}
	return ids
}

// modelFamily 取模型名的家族前缀（小写）：去掉命名空间路径后取首个 "-" 前的段，
// 如 glm-5.3[1m] → glm、gpt-4o → gpt；没有 "-" 时取整段。
func modelFamily(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))
	if name == "" {
		return ""
	}
	if i := strings.LastIndex(name, "/"); i >= 0 {
		name = name[i+1:]
	}
	if i := strings.Index(name, "-"); i > 0 {
		return name[:i]
	}
	return name
}

// planQuotaChannelIds 按模型名（含归一化候选）查分组下的渠道 id。
// 客户端可能带 [1m] 等上下文长度后缀请求（如 glm-5.3[1m]），而渠道
// 能力表注册的是基名，这里按 原始名 → 路由归一名 → 去后缀基名 依次回退。
func planQuotaChannelIds(group, modelName string) []int {
	for _, name := range planQuotaModelNames(modelName) {
		ids, err := model.GetChannelIdsByGroupModel(group, name)
		if err != nil {
			common.SysError(fmt.Sprintf("failed to query abilities for quota status: %v", err))
			return nil
		}
		if len(ids) > 0 {
			return ids
		}
	}
	return nil
}

// planQuotaModelNames 模型名匹配候选：原始名、路由归一名（去 @ 修饰/别名），
// 以及去掉末尾 [1m]/[64k] 上下文长度后缀的基名（及其路由归一名），去重保序。
func planQuotaModelNames(modelName string) []string {
	names := []string{modelName}
	seen := map[string]bool{modelName: true}
	add := func(n string) {
		if n != "" && !seen[n] {
			seen[n] = true
			names = append(names, n)
		}
	}
	add(ratio_setting.RoutingMatchModelName(modelName))
	if base := stripContextWindowSuffix(modelName); base != "" {
		add(base)
		add(ratio_setting.RoutingMatchModelName(base))
	}
	return names
}

// stripContextWindowSuffix 去掉模型名末尾的 [1m]/[64k] 等上下文窗口后缀，
// 形如 glm-5.3[1m] → glm-5.3；无该形态的后缀返回空串。
func stripContextWindowSuffix(name string) string {
	i := strings.LastIndex(name, "[")
	if i <= 0 || !strings.HasSuffix(name, "]") {
		return ""
	}
	return name[:i]
}

func buildDisabledGroupQuotaStatus(ctx context.Context, group string, channelIds []int) []ChannelQuotaStatus {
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
		if ch.Status == common.ChannelStatusAutoDisabled && IsPlanUsageChannel(ch) {
			disabled = append(disabled, ch)
		}
	}
	if len(disabled) == 0 {
		return nil
	}
	// 错误场景数据要准确：始终尝试实时刷新（内部有按渠道限流）
	statuses := buildChannelQuotaStatus(ctx, disabled, func(ch *model.Channel, cached *ZhipuUsageInfo) bool {
		return true
	})
	// 因其他原因被禁用、额度其实没满的渠道不出现在额度消息里，避免误导
	quotaExhausted := make([]ChannelQuotaStatus, 0, len(statuses))
	for _, s := range statuses {
		if s.Usage == nil || planUsageExhausted(s.Usage) {
			quotaExhausted = append(quotaExhausted, s)
		}
	}
	return quotaExhausted
}

// planUsageExhausted 套餐用量是否显示额度已用满：任一窗口已用 ≥100%。
// 账号池渠道要求全部账号用满；额度未知的账号不算。
func planUsageExhausted(usage *ZhipuUsageInfo) bool {
	if len(usage.Accounts) > 0 {
		return Sub2APIPoolExhausted(usage)
	}
	return (usage.FiveHour != nil && usage.FiveHour.UsedPercent >= 100) ||
		(usage.Weekly != nil && usage.Weekly.UsedPercent >= 100)
}

// GetGroupQuotaOverview 查询分组下所有套餐渠道的额度状态（不限渠道状态），
// 缓存过期时才实时刷新。用于用户概览面板。
func GetGroupQuotaOverview(ctx context.Context, channels []*model.Channel) []ChannelQuotaStatus {
	var planChannels []*model.Channel
	for _, ch := range channels {
		if IsPlanUsageChannel(ch) {
			planChannels = append(planChannels, ch)
		}
	}
	if len(planChannels) == 0 {
		return []ChannelQuotaStatus{}
	}
	return buildChannelQuotaStatus(ctx, planChannels, func(ch *model.Channel, cached *ZhipuUsageInfo) bool {
		if cached == nil {
			return true
		}
		return time.Since(time.Unix(cached.UpdatedAt, 0)) > planUsageCacheStaleAfter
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
		cached := latestPlanUsage(ch)
		statuses[i] = ChannelQuotaStatus{
			Label:  "渠道" + strconv.Itoa(i+1),
			Status: ch.Status,
			Usage:  cached,
		}
		if !needLive(ch, cached) {
			continue
		}
		if !shouldLiveRefreshPlanUsage(ch.Id) {
			// 刚刷新过（<1min），缓存视为新鲜
			continue
		}
		wg.Add(1)
		go func(idx int, channel *model.Channel) {
			defer wg.Done()
			liveCtx, cancel := context.WithTimeout(ctx, planUsageLiveTimeout(channel))
			defer cancel()
			usage, err := RefreshPlanUsageLive(liveCtx, channel)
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

// planUsageLiveTimeout 实时刷新的超时预算：按用量来源区分。
func planUsageLiveTimeout(ch *model.Channel) time.Duration {
	if IsSub2APIQuotaChannel(ch) {
		return sub2apiUsageLiveTimeout
	}
	return zhipuUsageLiveTimeout
}

// shouldLiveRefreshPlanUsage 按渠道限流：距上次刷新尝试不足 interval 则跳过。
func shouldLiveRefreshPlanUsage(channelId int) bool {
	now := time.Now().Unix()
	if last, ok := planUsageLiveRefreshAt.Load(channelId); ok {
		if now-last.(int64) < int64(planUsageLiveRefreshInterval/time.Second) {
			return false
		}
	}
	planUsageLiveRefreshAt.Store(channelId, now)
	return true
}

// ParseStoredPlanUsage 解析渠道 usage_info 字段里持久化的套餐用量，无数据或格式错误返回 nil。
func ParseStoredPlanUsage(ch *model.Channel) *ZhipuUsageInfo {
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
	if info.Provider != "zhipu" && info.Provider != "sub2api" {
		return nil
	}
	return &info
}

// latestPlanUsage 取渠道最近一次成功刷新的用量：优先进程内缓存，其次渠道自带的 usage_info。
func latestPlanUsage(ch *model.Channel) *ZhipuUsageInfo {
	if v, ok := planUsageLatest.Load(ch.Id); ok {
		if latest, ok := v.(*ZhipuUsageInfo); ok && latest != nil {
			return latest
		}
	}
	return ParseStoredPlanUsage(ch)
}

// RefreshPlanUsageLive 按渠道的用量来源实时刷新套餐用量并持久化到 usage_info。
// 任何失败都返回 err，由调用方决定降级策略。
func RefreshPlanUsageLive(ctx context.Context, ch *model.Channel) (*ZhipuUsageInfo, error) {
	var (
		usage *ZhipuUsageInfo
		err   error
	)
	if IsSub2APIQuotaChannel(ch) {
		usage, err = RefreshSub2APIUsageLive(ctx, ch)
	} else {
		usage, err = RefreshZhipuUsageLive(ctx, ch)
	}
	if err == nil && usage != nil {
		planUsageLatest.Store(ch.Id, usage)
	}
	return usage, err
}

// refreshPlanUsageForMessage 供请求路径（错误消息）取额度：按渠道限流实时刷新，
// 处于限流窗口或刷新失败时回退到最近一次的数据。返回 nil 表示额度未知。
func refreshPlanUsageForMessage(ctx context.Context, ch *model.Channel) *ZhipuUsageInfo {
	if !shouldLiveRefreshPlanUsage(ch.Id) {
		return latestPlanUsage(ch)
	}
	refreshCtx, cancel := context.WithTimeout(ctx, planUsageInRequestTimeout)
	defer cancel()
	usage, err := RefreshPlanUsageLive(refreshCtx, ch)
	if err != nil {
		common.SysError(fmt.Sprintf("failed to refresh plan usage for message (channel %d): %v", ch.Id, err))
		return latestPlanUsage(ch)
	}
	return usage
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

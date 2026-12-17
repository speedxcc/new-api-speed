package controller

import (
	"context"
	"net/http"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting"

	"github.com/gin-gonic/gin"
)

// GetUserGroupChannelUsage 用户概览面板数据：用户可见的各分组下所有套餐
// 渠道的额度状态（脱敏）。分组 = 用户自身分组 + 活跃订阅套餐绑定的分组
// （bind_group，与扣费侧 PreConsumeUserSubscription 的分组匹配一致），
// 每个分组一张卡，仍逐分组受管理员"分组额度面板"开关控制
// （visible=false 时前端隐藏面板）。缓存过期时实时刷新（带按渠道限流），
// 失败回退缓存数据。
func GetUserGroupChannelUsage(c *gin.Context) {
	id := c.GetInt("id")
	user, err := model.GetSelfUserById(id)
	if err != nil {
		common.ApiError(c, err)
		return
	}

	groups := userQuotaPanelGroups(user.Id, user.Group)
	groupLabels := setting.GetUserUsableGroupsCopy()

	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	defer cancel()

	visible := false
	cards := make([]gin.H, 0, len(groups))
	var firstChannels any = []service.ChannelQuotaStatus{}
	for _, group := range groups {
		if !setting.IsGroupUsagePanelEnabled(group) {
			continue
		}
		channels, err := model.GetChannelsByGroup(group)
		if err != nil {
			// 单个分组查询失败不报错，跳过该分组
			common.SysError("failed to load channels for usage panel: " + err.Error())
			continue
		}
		statuses := service.GetGroupQuotaOverview(ctx, channels)
		if !visible {
			// 兼容旧响应结构：首个可见分组的渠道列表
			firstChannels = statuses
			visible = true
		}
		cards = append(cards, gin.H{
			"group":    group,
			"label":    groupLabels[group],
			"channels": statuses,
		})
	}

	c.JSON(http.StatusOK, gin.H{"success": true, "message": "", "data": gin.H{
		"visible":  visible,
		"group":    user.Group,
		"channels": firstChannels,
		"groups":   cards,
	}})
}

// userQuotaPanelGroups 用户额度面板的分组集合：用户自身分组在前，
// 之后是活跃订阅绑定的分组（去重，按订阅最早到期时间升序）。
func userQuotaPanelGroups(userId int, userGroup string) []string {
	groups := []string{userGroup}
	seen := map[string]bool{userGroup: true}
	bindGroups, err := model.GetUserActiveBindGroups(userId)
	if err != nil {
		common.SysError("failed to load subscription bind groups: " + err.Error())
		return groups
	}
	for _, g := range bindGroups {
		if g != "" && !seen[g] {
			seen[g] = true
			groups = append(groups, g)
		}
	}
	return groups
}

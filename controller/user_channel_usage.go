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

// GetUserGroupChannelUsage 用户概览面板数据：当前用户所属分组下所有智谱套餐
// 渠道的额度状态（脱敏）。仅在管理员开启"分组额度面板"的分组可见（visible=false
// 时前端隐藏面板）。缓存过期时实时刷新（带按渠道限流），失败回退缓存数据。
func GetUserGroupChannelUsage(c *gin.Context) {
	id := c.GetInt("id")
	user, err := model.GetSelfUserById(id)
	if err != nil {
		common.ApiError(c, err)
		return
	}

	group := user.Group
	response := gin.H{
		"visible":  false,
		"group":    group,
		"channels": []service.ChannelQuotaStatus{},
	}
	if !setting.IsGroupUsagePanelEnabled(group) {
		c.JSON(http.StatusOK, gin.H{"success": true, "message": "", "data": response})
		return
	}

	channels, err := model.GetChannelsByGroup(group)
	if err != nil {
		// 查询失败不报错，面板展示空状态
		common.SysError("failed to load channels for usage panel: " + err.Error())
		c.JSON(http.StatusOK, gin.H{"success": true, "message": "", "data": response})
		return
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	defer cancel()
	statuses := service.GetGroupQuotaOverview(ctx, channels)

	response["visible"] = true
	response["channels"] = statuses
	c.JSON(http.StatusOK, gin.H{"success": true, "message": "", "data": response})
}

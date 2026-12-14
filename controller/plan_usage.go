package controller

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// planUsageFetchTimeout 管理端手动刷新一次套餐用量的超时（Sub2API 需逐账号查询，给足余量）
const planUsageFetchTimeout = 20 * time.Second

// GetChannelPlanUsage 查询渠道的套餐用量并持久化到 usage_info：
// 智谱渠道查 GLM Coding Plan 官方接口，配置了 Sub2API 管理密钥的渠道查其账号池。
// 路由沿用 /:id/zhipu/usage（前端既有调用）。
func GetChannelPlanUsage(c *gin.Context) {
	channelId, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		common.ApiError(c, fmt.Errorf("invalid channel id: %w", err))
		return
	}

	ch, err := model.GetChannelById(channelId, true)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	if ch == nil {
		c.JSON(http.StatusOK, gin.H{"success": false, "message": "channel not found"})
		return
	}

	usage, err := fetchPlanUsageForChannel(c, ch)
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"success": false, "message": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "message": "", "data": usage})
}

// fetchPlanUsageForChannel 实时查询渠道套餐用量并持久化，返回可序列化的用量信息。
func fetchPlanUsageForChannel(c *gin.Context, ch *model.Channel) (*service.ZhipuUsageInfo, error) {
	if !service.IsPlanUsageChannel(ch) {
		return nil, fmt.Errorf("仅支持智谱套餐渠道，或配置了 Sub2API 管理密钥的渠道")
	}
	if ch.ChannelInfo.IsMultiKey {
		return nil, fmt.Errorf("多密钥渠道不支持用量查询")
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), planUsageFetchTimeout)
	defer cancel()
	usage, err := service.RefreshPlanUsageLive(ctx, ch)
	if err != nil {
		common.SysError(fmt.Sprintf("failed to fetch plan usage (channel %d): %v", ch.Id, err))
		return nil, err
	}
	return usage, nil
}

// refreshPlanChannelUsage 批量/定时任务用：静默刷新套餐渠道用量，失败仅记日志。
func refreshPlanChannelUsage(ch *model.Channel) {
	ctx, cancel := context.WithTimeout(context.Background(), planUsageFetchTimeout)
	defer cancel()
	if _, err := service.RefreshPlanUsageLive(ctx, ch); err != nil {
		common.SysError(fmt.Sprintf("failed to fetch plan usage (channel %d): %v", ch.Id, err))
	}
}

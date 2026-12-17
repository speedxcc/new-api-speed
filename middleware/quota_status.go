package middleware

import (
	"context"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting"

	"github.com/gin-gonic/gin"
)

// 分组渠道额度状态错误增强：
// 套餐渠道（GLM 套餐、Sub2API 账号池）因 5 小时/每周额度限制全部被自动禁用后，
// "无可用渠道"的 503 在 Claude Code 等客户端只会显示成"模型不存在/无权限"。
// 这里把该分组每个渠道的套餐用量与恢复时间拼进错误消息，用户能直接看到什么时候可用。
// 渠道名脱敏（渠道1/渠道2…），与用户概览面板的展示保持一致。

// quotaStatusTimeout 整个额度状态构建（含并行实时刷新）的总预算
const quotaStatusTimeout = 8 * time.Second

// quotaStatusMessage 若分组+模型下存在"自动禁用且额度已用满"的套餐渠道，
// 返回带各渠道额度状态与恢复时间的完整错误消息；否则返回空串（沿用原消息）。
// 与用户概览的额度面板同一开关：管理员未对该分组开启"分组额度面板"时不附加。
func quotaStatusMessage(c *gin.Context, group, modelName string) string {
	// auto 分组无法直接对应渠道，退回用户自身分组
	if group == "" || group == "auto" {
		group = common.GetContextKeyString(c, constant.ContextKeyUserGroup)
		if group == "" || group == "auto" {
			return ""
		}
	}
	if !setting.IsGroupUsagePanelEnabled(group) {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), quotaStatusTimeout)
	defer cancel()
	statuses := service.GetDisabledGroupQuotaStatus(ctx, group, modelName)
	if len(statuses) == 0 {
		return ""
	}

	var sb strings.Builder
	sb.WriteString(i18n.T(c, i18n.MsgDistributorNoAvailableChannelQuota, map[string]any{
		"Group": group,
		"Model": modelName,
	}))
	for _, line := range service.FormatPlanQuotaLines(c, statuses) {
		sb.WriteString("\n")
		sb.WriteString(line)
	}
	return sb.String()
}

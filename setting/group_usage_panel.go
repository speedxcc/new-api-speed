package setting

import (
	"strings"

	"github.com/QuantumNous/new-api/common"
)

// groupUsagePanel 记录开启了"用户概览面板渠道额度展示"的分组。
// key=分组名,value=true 表示该分组的用户登录后，概览页会展示该分组下
// 所有智谱套餐渠道的已用/剩余额度与恢复时间（渠道名脱敏）。
// 未出现的分组默认不展示。
var groupUsagePanel = map[string]bool{}

// IsGroupUsagePanelEnabled 返回该分组是否开启用户额度面板。
func IsGroupUsagePanelEnabled(group string) bool {
	return groupUsagePanel[group]
}

func UpdateGroupUsagePanelByJsonString(jsonString string) error {
	groupUsagePanel = make(map[string]bool)
	if strings.TrimSpace(jsonString) == "" {
		return nil
	}
	return common.Unmarshal([]byte(jsonString), &groupUsagePanel)
}

func GroupUsagePanel2JsonString() string {
	jsonBytes, err := common.Marshal(groupUsagePanel)
	if err != nil {
		return "{}"
	}
	return string(jsonBytes)
}

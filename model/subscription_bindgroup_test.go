package model

import (
	"path/filepath"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
	"gorm.io/gorm/schema"
)

// GetUserActiveBindGroups：活跃订阅的绑定分组去重返回（空绑定/过期/取消的不算），
// 按最早到期时间升序（与扣费顺序一致）。
func TestGetUserActiveBindGroups(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "sub-bindgroup.db")),
		&gorm.Config{NamingStrategy: schema.NamingStrategy{TablePrefix: "sub_bindgroup_test_"}})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&UserSubscription{}))
	previousDB := DB
	DB = db
	t.Cleanup(func() {
		DB = previousDB
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close() // 释放 sqlite 句柄,避免 Windows 下 TempDir 清理失败
		}
	})

	now := common.GetTimestamp()
	day := int64(86400)
	mk := func(groupId string, bind string, status string, end int64) *UserSubscription {
		return &UserSubscription{UserId: 1, PlanId: 1, Status: status, BindGroup: bind, StartTime: now - day, EndTime: end}
	}
	// chatgpt 两个订阅(最早到期 3 天后),glm 一个(1 天后,先用);过期/取消/空绑定不出现
	require.NoError(t, db.Create(mk("a", "chatgpt", "active", now+3*day)).Error)
	require.NoError(t, db.Create(mk("b", "chatgpt", "active", now+5*day)).Error)
	require.NoError(t, db.Create(mk("c", "glm", "active", now+1*day)).Error)
	require.NoError(t, db.Create(mk("d", "expired", "expired", now+9*day)).Error)
	require.NoError(t, db.Create(mk("e", "cancelled", "active", now-day)).Error) // end_time 已过
	require.NoError(t, db.Create(mk("f", "", "active", now+9*day)).Error)       // 空绑定(旧语义)
	// 其他用户的订阅不影响
	require.NoError(t, db.Create(&UserSubscription{UserId: 2, PlanId: 1, Status: "active", BindGroup: "other", StartTime: now - day, EndTime: now + day}).Error)

	groups, err := GetUserActiveBindGroups(1)
	require.NoError(t, err)
	assert.Equal(t, []string{"glm", "chatgpt"}, groups, "去重、排除过期/取消/空绑定,按最早到期升序")

	none, err := GetUserActiveBindGroups(2)
	require.NoError(t, err)
	assert.Equal(t, []string{"other"}, none)

	_, err = GetUserActiveBindGroups(0)
	assert.Error(t, err)

	empty, err := GetUserActiveBindGroups(999)
	require.NoError(t, err)
	assert.Empty(t, empty)
}

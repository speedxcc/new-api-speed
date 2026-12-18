package model

import (
	"path/filepath"
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupQuotaDataTestDB(t *testing.T) {
	t.Helper()
	// 不加表前缀：usedata 的查询用 DB.Table("quota_data") 字面表名
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "quota-data.db")), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&QuotaData{}))
	previousDB := DB
	DB = db
	t.Cleanup(func() {
		DB = previousDB
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
}

// GetQuotaDataGroupByUser：按用户聚合，model_name/use_group 非空时过滤。
func TestGetQuotaDataGroupByUserFilters(t *testing.T) {
	setupQuotaDataTestDB(t)
	base := int64(1700000000)
	rows := []QuotaData{
		{Username: "alice", ModelName: "glm-5.3", UseGroup: "glm", CreatedAt: base, Count: 1, Quota: 100},
		{Username: "alice", ModelName: "gpt-5.3", UseGroup: "chatgpt", CreatedAt: base, Count: 2, Quota: 200},
		{Username: "bob", ModelName: "glm-5.3", UseGroup: "glm", CreatedAt: base, Count: 3, Quota: 300},
		// 范围外
		{Username: "carol", ModelName: "glm-5.3", UseGroup: "glm", CreatedAt: base + 10*86400, Count: 9, Quota: 900},
	}
	for i := range rows {
		require.NoError(t, DB.Create(&rows[i]).Error)
	}

	// 不过滤:alice=3 次/300 quota,bob=3/300,carol 不在范围
	all, err := GetQuotaDataGroupByUser(base-1, base+86400, "", "")
	require.NoError(t, err)
	byUser := map[string]*QuotaData{}
	for _, d := range all {
		byUser[d.Username] = d
	}
	assert.Len(t, byUser, 2)
	assert.Equal(t, 300, byUser["alice"].Quota)
	assert.Equal(t, 3, byUser["bob"].Count)

	// 模型过滤:只剩 gpt-5.3 → alice 2/200
	byModel, err := GetQuotaDataGroupByUser(base-1, base+86400, "gpt-5.3", "")
	require.NoError(t, err)
	require.Len(t, byModel, 1)
	assert.Equal(t, "alice", byModel[0].Username)
	assert.Equal(t, 200, byModel[0].Quota)

	// 分组过滤:glm → alice(1/100)+bob(3/300)
	byGroup, err := GetQuotaDataGroupByUser(base-1, base+86400, "", "glm")
	require.NoError(t, err)
	assert.Len(t, byGroup, 2)

	// 模型×分组交叉:gpt-5.3+glm → 空
	cross, err := GetQuotaDataGroupByUser(base-1, base+86400, "gpt-5.3", "glm")
	require.NoError(t, err)
	assert.Empty(t, cross)
}

// GetQuotaDataFilterOptions：时间范围内的模型/分组去重升序，空值不出现。
func TestGetQuotaDataFilterOptions(t *testing.T) {
	setupQuotaDataTestDB(t)
	base := int64(1700000000)
	rows := []QuotaData{
		{Username: "a", ModelName: "gpt-5.3", UseGroup: "chatgpt", CreatedAt: base},
		{Username: "b", ModelName: "glm-5.3", UseGroup: "glm", CreatedAt: base},
		{Username: "c", ModelName: "glm-5.3", UseGroup: "glm", CreatedAt: base},
		{Username: "d", ModelName: "", UseGroup: "", CreatedAt: base},
		{Username: "e", ModelName: "deepseek", UseGroup: "default", CreatedAt: base + 10*86400},
	}
	for i := range rows {
		require.NoError(t, DB.Create(&rows[i]).Error)
	}

	opts, err := GetQuotaDataFilterOptions(base-1, base+86400)
	require.NoError(t, err)
	assert.Equal(t, []string{"glm-5.3", "gpt-5.3"}, opts.Models)
	assert.Equal(t, []string{"chatgpt", "glm"}, opts.Groups)

	// 空范围不报错,返回空切片而非 nil(JSON 序列化为 [] 而非 null)
	empty, err := GetQuotaDataFilterOptions(0, 1)
	require.NoError(t, err)
	assert.Equal(t, []string{}, empty.Models)
	assert.Equal(t, []string{}, empty.Groups)
}

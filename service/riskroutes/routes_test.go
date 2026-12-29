package riskroutes

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/stretchr/testify/require"
)

func TestFeed(t *testing.T) {
	origin := "http://sub2api:8080"
	p := &publisher{dir: t.TempDir(), origin: origin, key: []byte(strings.Repeat("s", 32))}
	require.NoError(t, os.Mkdir(filepath.Join(p.dir, "attempts"), 0750))
	active.Store(p)
	t.Cleanup(func() { active.Store(nil) })
	a := &model.Channel{Id: 1, Status: 1, Type: 1, Key: "synthetic-A", BaseURL: &origin}
	b := &model.Channel{Id: 2, Status: 1, Type: 1, Key: "synthetic-B\nsynthetic-A", BaseURL: &origin, ChannelInfo: model.ChannelInfo{IsMultiKey: true}}
	list := []*model.Channel{a, b}
	first := p.build(list)
	p.latest.Store(first)
	require.Len(t, first.Slots, 3)
	require.Equal(t, first.Slots[0].Fingerprint, first.Slots[2].Fingerprint)
	require.NotEqual(t, first.Slots[0].Generation, first.Slots[2].Generation)
	data, err := common.Marshal(first)
	require.NoError(t, err)
	require.NotContains(t, string(data), "synthetic-")
	b.Key = "synthetic-A\nsynthetic-B"
	second := p.build(list)
	require.Equal(t, first.Slots[1], second.Slots[2])
	req := httptest.NewRequest("POST", origin+"/v1/responses", nil)
	req.Header.Set("Authorization", "Bearer synthetic-B")
	managed, proof := Attempt(req, 2)
	require.True(t, managed)
	require.NotNil(t, proof)
	trace := strings.Repeat("a", 32)
	proof(trace)
	data, err = os.ReadFile(filepath.Join(p.dir, "attempts", trace))
	require.NoError(t, err)
	require.Contains(t, string(data), first.Slots[1].Generation)
	require.NotContains(t, string(data), first.Slots[1].Fingerprint)
	_, proof = Attempt(req, 1)
	require.Nil(t, proof)
	req.Header["authorization"] = []string{"Bearer synthetic-A"}
	_, proof = Attempt(req, 2)
	require.Nil(t, proof)
	req.URL.Host = "other:8080"
	managed, proof = Attempt(req, 2)
	require.False(t, managed)
	require.Nil(t, proof)
	b.ChannelInfo.MultiKeyStatusList = map[int]int{1: 2}
	a.Status = 2
	third := p.build(list)
	require.Len(t, third.Slots, 1)
	p.latest.Store(third)
	a.Status = 1
	require.NotEqual(t, first.Slots[0].Generation, p.build(list).Slots[0].Generation)
	require.Empty(t, p.build(nil).Slots)
}

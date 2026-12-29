// Package riskroutes publishes a local, read-only feed to the observation worker.
// The writer is the gateway. The worker never receives a channel credential.
package riskroutes

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
)

type slot struct {
	Channel     int    `json:"channel"`
	Fingerprint string `json:"fingerprint"`
	Generation  string `json:"generation"`
}
type snapshot struct {
	At      int64  `json:"at"`
	Slots   []slot `json:"slots"`
	Invalid []int  `json:"invalid"`
}
type publisher struct {
	dir, origin string
	key         []byte
	latest      atomic.Pointer[snapshot]
	wake        chan struct{}
}

var active atomic.Pointer[publisher]

func (p *publisher) fingerprint(key string) string {
	h := hmac.New(sha256.New, p.key)
	h.Write([]byte("sf-route-v1:" + p.origin + ":" + key))
	return hex.EncodeToString(h.Sum(nil))
}

func (p *publisher) build(channels []*model.Channel) *snapshot {
	s := &snapshot{At: time.Now().Unix(), Slots: []slot{}, Invalid: []int{}}
	type pair struct {
		channel int
		hash    string
	}
	old := map[pair]string{}
	if last := p.latest.Load(); last != nil {
		for _, v := range last.Slots {
			old[pair{v.Channel, v.Fingerprint}] = v.Generation
		}
	}
	for _, c := range channels {
		if c.Status != common.ChannelStatusEnabled || strings.TrimRight(c.GetBaseURL(), "/") != p.origin {
			continue
		}
		if c.Type != constant.ChannelTypeOpenAI {
			s.Invalid = append(s.Invalid, c.Id)
			continue
		}
		keys := []string{c.Key}
		if c.ChannelInfo.IsMultiKey {
			keys = c.GetKeys()
		}
		seen := map[string]bool{}
		for i, k := range keys {
			if state, ok := c.ChannelInfo.MultiKeyStatusList[i]; c.ChannelInfo.IsMultiKey && ok && state != common.ChannelStatusEnabled {
				continue
			}
			if k == "" || k != strings.TrimSpace(k) || strings.ContainsAny(k, "\r\n") {
				if !slices.Contains(s.Invalid, c.Id) {
					s.Invalid = append(s.Invalid, c.Id)
				}
				continue
			}
			if seen[k] {
				continue
			}
			seen[k] = true
			hash := p.fingerprint(k)
			generation := old[pair{c.Id, hash}]
			if generation == "" {
				var id [16]byte
				rand.Read(id[:])
				generation = hex.EncodeToString(id[:])
			}
			s.Slots = append(s.Slots, slot{c.Id, hash, generation})
		}
		if len(seen) == 0 && !slices.Contains(s.Invalid, c.Id) {
			s.Invalid = append(s.Invalid, c.Id)
		}
	}
	return s
}

func write(path string, value any) error {
	data, err := common.Marshal(value)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".pending-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err == nil {
		err = f.Chmod(0640)
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func (p *publisher) refresh() error {
	channels, err := model.GetAllChannels(0, 0, true, true)
	if err != nil {
		return err
	}
	next := p.build(channels)
	if err = write(filepath.Join(p.dir, "routes.json"), next); err != nil {
		return err
	}
	p.latest.Store(next)
	return nil
}

// Notify coalesces bursts of admin writes. Scheduled refresh also covers
// automatic disablement and changes outside the admin handlers.
func Notify() {
	if p := active.Load(); p != nil {
		select {
		case p.wake <- struct{}{}:
		default:
		}
	}
}

func Start() error {
	dir := os.Getenv("SF_ROUTE_DIR")
	if dir == "" {
		return nil
	}
	origin := os.Getenv("SF_ROUTE_ORIGIN")
	u, err := url.Parse(origin)
	key := os.Getenv("SF_ROUTE_KEY")
	if err != nil || u.Hostname() == "" || !slices.Contains([]string{"http", "https"}, u.Scheme) || origin != u.Scheme+"://"+u.Host || len(key) < 32 || !filepath.IsAbs(dir) {
		return fmt.Errorf("invalid local route feed settings")
	}
	p := &publisher{dir: dir, origin: origin, key: []byte(key), wake: make(chan struct{}, 1)}
	if err = os.MkdirAll(filepath.Join(dir, "attempts"), 0750); err != nil {
		return err
	}
	// The application writes a dedicated named volume. Only the worker's
	// unprivileged group can read proofs, including newly created files.
	if dir == "/run/sf-routes" {
		for _, path := range []string{dir, filepath.Join(dir, "attempts")} {
			if err = os.Chown(path, -1, 1000); err != nil {
				return err
			}
			if err = os.Chmod(path, 0750|os.ModeSetgid); err != nil {
				return err
			}
		}
	}
	if err = p.refresh(); err != nil {
		return err
	}
	active.Store(p)
	go func() {
		tick := time.NewTicker(15 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-p.wake:
				time.Sleep(100 * time.Millisecond)
			case <-tick.C:
			}
			now := time.Now()
			if p.refresh() != nil {
				common.SysError("Risk route snapshot unavailable")
			}
			entries, _ := os.ReadDir(filepath.Join(dir, "attempts"))
			for _, e := range entries {
				if meta, err := e.Info(); err == nil && meta.Mode().IsRegular() && now.Sub(meta.ModTime()) > 10*time.Minute {
					_ = os.Remove(filepath.Join(dir, "attempts", e.Name()))
				}
			}
		}
	}()
	return nil
}

// Attempt binds a trace to the final request, after all header overrides.
// Only keep a proof for a pre-block response. No per-request network call.
func Attempt(req *http.Request, channel int) (bool, func(string)) {
	p := active.Load()
	if p == nil || req.URL.Scheme+"://"+req.URL.Host != p.origin {
		return false, nil
	}
	if req.URL.User != nil || req.Host != "" && req.Host != req.URL.Host {
		return true, nil
	}
	var auth []string
	for k, v := range req.Header {
		if strings.EqualFold(k, "Authorization") {
			auth = append(auth, v...)
		}
		if strings.EqualFold(k, "X-Api-Key") {
			return true, nil
		}
	}
	if len(auth) != 1 || !strings.HasPrefix(auth[0], "Bearer ") || req.URL.Query().Has("key") {
		return true, nil
	}
	hash := p.fingerprint(strings.TrimPrefix(auth[0], "Bearer "))
	s := p.latest.Load()
	if s == nil || time.Now().Unix()-s.At > 60 {
		return true, nil
	}
	for _, v := range s.Slots {
		if v.Channel == channel && v.Fingerprint == hash {
			return true, func(trace string) {
				if len(trace) != 32 {
					return
				}
				if _, err := hex.DecodeString(trace); err != nil {
					return
				}
				proof := map[string]any{"channel": channel, "generation": v.Generation, "at": time.Now().Unix()}
				if write(filepath.Join(p.dir, "attempts", trace), proof) != nil {
					common.SysError("Risk attempt proof unavailable")
				}
			}
		}
	}
	return true, nil
}

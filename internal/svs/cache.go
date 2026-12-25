package svs

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const DefaultMaxCacheBytes int64 = 512 * 1024 * 1024 // 512 MiB phrase-level WAV cache

type PhraseCache struct {
	mu       sync.Mutex
	dir      string
	maxBytes int64
}

func NewPhraseCache(dir string, maxBytes int64) *PhraseCache {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxCacheBytes
	}
	return &PhraseCache{dir: dir, maxBytes: maxBytes}
}

func CacheKeyForRequest(voicebankID, vbStamp, lang string, notes []PhraseNote) string {
	return CacheKeyForRequestWithExpr(voicebankID, vbStamp, lang, notes, nil)
}

func CacheKeyForRequestWithExpr(voicebankID, vbStamp, lang string, notes []PhraseNote, expr *ExpressionParams) string {
	payload, _ := json.Marshal(struct {
		VB    string            `json:"vb"`
		Stamp string            `json:"stamp,omitempty"`
		Lang  string            `json:"lang"`
		Notes []PhraseNote      `json:"notes"`
		Expr  *ExpressionParams `json:"expr,omitempty"`
	}{
		VB:    voicebankID,
		Stamp: strings.TrimSpace(vbStamp),
		Lang:  strings.ToLower(strings.TrimSpace(lang)),
		Notes: notes,
		Expr:  expr,
	})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func (c *PhraseCache) PathForKey(key string) string {
	return filepath.Join(c.dir, key+".wav")
}

func (c *PhraseCache) Get(key string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	p := c.PathForKey(key)
	b, err := os.ReadFile(p)
	if err != nil || len(b) < 44 {
		return nil, false
	}
	now := time.Now()
	_ = os.Chtimes(p, now, now)
	return b, true
}

func (c *PhraseCache) Prune() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pruneLocked()
}

func (c *PhraseCache) pruneLocked() {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	type item struct {
		path string
		size int64
		mod  time.Time
	}
	var list []item
	var total int64
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".wav") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		total += info.Size()
		list = append(list, item{path: filepath.Join(c.dir, e.Name()), size: info.Size(), mod: info.ModTime()})
	}
	if total <= c.maxBytes {
		return
	}
	sort.Slice(list, func(i, j int) bool { return list[i].mod.Before(list[j].mod) })
	for _, it := range list {
		if total <= c.maxBytes {
			break
		}
		if os.Remove(it.path) == nil {
			total -= it.size
		}
	}
}

func (c *PhraseCache) Stats() (count int, totalBytes int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return 0, 0
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".wav") {
			continue
		}
		if info, err := e.Info(); err == nil {
			count++
			totalBytes += info.Size()
		}
	}
	return count, totalBytes
}

func (c *PhraseCache) Clear() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".wav") {
			_ = os.Remove(filepath.Join(c.dir, e.Name()))
		}
	}
	return nil
}

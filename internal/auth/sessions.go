package auth

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	// RememberSessTTL is the 30-day persistent session lifetime when "记住账号" is checked.
	RememberSessTTL = 30 * 24 * time.Hour
	// RememberRenewThreshold slides an active remembered session back to a full 30 days
	// whenever fewer than 15 days remain (limits disk writes to ~once per 15 days).
	RememberRenewThreshold = 15 * 24 * time.Hour
)

// persistedSession stores strictly hashed session metadata on disk (`.tymp-sessions.json`, 0600).
// Raw Bearer/cookie tokens are NEVER persisted, and Tier 4 host-unrestricted elevation
// (ElevatedTo) is intentionally excluded so elevation never survives server restarts.
type persistedSession struct {
	TokenSHA256 string    `json:"tokenSha256"`
	Username    string    `json:"username,omitempty"`
	Role        string    `json:"role"`
	AIEnabled   bool      `json:"aiEnabled"`
	RememberMe  bool      `json:"rememberMe"`
	CreatedAt   time.Time `json:"createdAt"`
	ExpiresAt   time.Time `json:"expiresAt"`
}

type sessionsFilePayload struct {
	Version  int                          `json:"version"`
	Sessions map[string]*persistedSession `json:"sessions"`
}

// ResolveSessionTTL computes session TTL and persistence policy from client mode and rememberMe flag.
// When rememberMe is omitted (nil), preserves legacy API v1 behavior (7d token / 24h cookie).
func ResolveSessionTTL(tokenMode bool, rememberMe *bool) (ttl time.Duration, persist bool, remember bool) {
	if rememberMe != nil {
		if *rememberMe {
			return RememberSessTTL, true, true
		}
		return DefaultSessTTL, false, false
	}
	if tokenMode {
		return DefaultMobileSessTTL, false, false
	}
	return DefaultSessTTL, false, false
}

func (m *Manager) loadSessionsLocked() error {
	m.persisted = make(map[string]*persistedSession)
	p := strings.TrimSpace(m.cfg.SessionsFilePath)
	if p == "" {
		return nil
	}
	data, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read sessions file: %w", err)
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return nil
	}
	var payload sessionsFilePayload
	if err := json.Unmarshal(data, &payload); err != nil {
		return fmt.Errorf("parse sessions file: %w", err)
	}
	now := time.Now()
	for k, ps := range payload.Sessions {
		if ps == nil || !now.Before(ps.ExpiresAt) {
			continue
		}
		hash := strings.ToLower(strings.TrimSpace(ps.TokenSHA256))
		if hash == "" {
			hash = strings.ToLower(strings.TrimSpace(k))
		}
		if len(hash) != 64 {
			continue
		}
		ps.TokenSHA256 = hash
		m.persisted[hash] = ps
	}
	return nil
}

func (m *Manager) saveSessionsLocked() error {
	p := strings.TrimSpace(m.cfg.SessionsFilePath)
	if p == "" {
		return nil
	}
	now := time.Now()
	for k, ps := range m.persisted {
		if ps == nil || !now.Before(ps.ExpiresAt) {
			delete(m.persisted, k)
		}
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	payload := sessionsFilePayload{
		Version:  1,
		Sessions: m.persisted,
	}
	b, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Chmod(p, 0o600)
	return nil
}

func (m *Manager) persistSessionLocked(s *Session) {
	if s == nil || !s.RememberMe || strings.TrimSpace(m.cfg.SessionsFilePath) == "" {
		return
	}
	h := HashToken(s.ID)
	m.persisted[h] = &persistedSession{
		TokenSHA256: h,
		Username:    s.Username,
		Role:        s.Role,
		AIEnabled:   s.AIEnabled,
		RememberMe:  true,
		CreatedAt:   s.CreatedAt.UTC(),
		ExpiresAt:   s.ExpiresAt.UTC(),
	}
	_ = m.saveSessionsLocked()
}

// lookupOrHydrateSession validates a raw session token against in-memory sessions and
// persisted hashed sessions (surviving server restarts), extending active remembered
// sessions on a sliding 30-day window when < 15 days remain.
func (m *Manager) lookupOrHydrateSession(tok string) (*Session, bool) {
	if tok == "" || IsSyntheticSessionID(tok) {
		return nil, false
	}
	now := time.Now()

	m.mu.RLock()
	s, ok := m.sessions[tok]
	var needSlide bool
	if ok && now.Before(s.ExpiresAt) {
		needSlide = s.RememberMe && s.ExpiresAt.Sub(now) < RememberRenewThreshold
		if !needSlide {
			m.mu.RUnlock()
			return s, true
		}
	}
	var hasPersisted bool
	var tokHash string
	if !ok && len(m.persisted) > 0 {
		tokHash = HashToken(tok)
		if ps, pok := m.persisted[tokHash]; pok && now.Before(ps.ExpiresAt) {
			hasPersisted = true
		}
	}
	m.mu.RUnlock()

	if ok && needSlide {
		m.mu.Lock()
		if cur, cok := m.sessions[tok]; cok && now.Before(cur.ExpiresAt) {
			if cur.RememberMe && cur.ExpiresAt.Sub(now) < RememberRenewThreshold {
				cur.ExpiresAt = now.Add(RememberSessTTL)
				m.persistSessionLocked(cur)
			}
			m.mu.Unlock()
			return cur, true
		}
		m.mu.Unlock()
		return nil, false
	}

	if !hasPersisted {
		return nil, false
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if cur, cok := m.sessions[tok]; cok && now.Before(cur.ExpiresAt) {
		return cur, true
	}
	ps, pok := m.persisted[tokHash]
	if !pok || !now.Before(ps.ExpiresAt) {
		delete(m.persisted, tokHash)
		return nil, false
	}
	aiEnabled := ps.AIEnabled
	if ps.Role == RoleUser {
		rec, uok := m.users[ps.Username]
		if !uok || rec == nil {
			delete(m.persisted, tokHash)
			_ = m.saveSessionsLocked()
			return nil, false
		}
		aiEnabled = rec.AIUnlocked
	}
	exp := ps.ExpiresAt
	slid := false
	if ps.RememberMe && exp.Sub(now) < RememberRenewThreshold {
		exp = now.Add(RememberSessTTL)
		ps.ExpiresAt = exp.UTC()
		slid = true
	}
	if ps.AIEnabled != aiEnabled {
		ps.AIEnabled = aiEnabled
		slid = true
	}
	if slid {
		_ = m.saveSessionsLocked()
	}
	hydrated := &Session{
		ID:         tok,
		Username:   ps.Username,
		Role:       ps.Role,
		AIEnabled:  aiEnabled,
		RememberMe: ps.RememberMe,
		CreatedAt:  ps.CreatedAt,
		ExpiresAt:  exp,
	}
	m.sessions[tok] = hydrated
	return hydrated, true
}

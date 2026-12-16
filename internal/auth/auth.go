package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/argon2"
)

const (
	CookieName      = "tymp_session"
	DefaultSessTTL  = 24 * time.Hour
	DefaultElevTTL  = 60 * time.Minute
	WSTicketTTL     = 30 * time.Second
)

var (
	ErrUnauthorized     = errors.New("unauthorized")
	ErrRateLimited      = errors.New("too many login attempts")
	ErrUnsafeBindConfig = errors.New("refusing to bind non-loopback address without authentication (set password/token or pass --unsafe-no-auth)")
	ErrUnsafeFullAccess = errors.New("refusing to enable --allow-ai-full-access on non-loopback address without authentication")
)

type Config struct {
	Enabled            bool
	PasswordHash       string   // format: argon2id$v=19$m=65536,t=3,p=2$<saltB64>$<hashB64>
	APITokenSHA256     string   // optional hex sha256 of static admin Bearer token
	AIInviteCodeSHA256 string   // optional hex sha256 of dedicated AI invite code for RoleUser accounts (strictly separate from admin --token)
	UsersFilePath      string   // optional path to persistent .tymp-users.json for multi-user login/register
	SessionsFilePath   string   // optional path to persistent .tymp-sessions.json (hashed tokens only, mode 0600)
	AllowRegister      bool     // whether public POST /api/v1/auth/register is allowed (when UsersFilePath is set)
	AllowedOrigins     []string // optional explicit WS/CORS origins; same-host is also permitted
	SecureCookie       bool
	AllowAIFullAccess  bool
	BindAddr           string
	UnsafeNoAuth       bool
}

type Session struct {
	ID         string
	Username   string    // empty for legacy admin / bearer / local desktop sessions
	Role       string    // RoleLocal | RoleAdmin | RoleUser
	AIEnabled  bool      // true for local, admin, static token, or users who redeemed the invite code
	RememberMe bool      // true => 30-day sliding session persisted across server restarts
	CreatedAt  time.Time
	ExpiresAt  time.Time
	ElevatedTo time.Time // non-zero & future => unlocked for host-unrestricted AI
}

type bucket struct {
	tokens float64
	last   time.Time
}

type wsTicket struct {
	SessionID string
	ExpiresAt time.Time
}

type Manager struct {
	cfg           Config
	mu            sync.RWMutex
	users         map[string]*UserRecord
	sessions      map[string]*Session
	syntheticElev map[string]time.Time // elevation deadlines for synthetic IDs ("bearer"/"local"), never used for session auth lookup
	persisted     map[string]*persistedSession
	wsTickets     map[string]wsTicket
	rlMu          sync.Mutex
	buckets       map[string]*bucket
}

// IsSyntheticSessionID reports whether id is a reserved synthetic session identifier
// that must never be accepted as a lookup credential in m.sessions.
func IsSyntheticSessionID(id string) bool {
	return id == "bearer" || id == "local" || id == "desktop"
}

// SessionFingerprint returns a non-reversible short fingerprint safe for audit logs.
func SessionFingerprint(sid string) string {
	s := strings.TrimSpace(sid)
	if s == "" || IsSyntheticSessionID(s) {
		return s
	}
	return "sid:" + HashToken(s)[:16]
}

func IsLoopbackAddr(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	host = strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func ValidateStartup(cfg Config) error {
	loop := IsLoopbackAddr(cfg.BindAddr)
	if !cfg.Enabled && !loop {
		if cfg.AllowAIFullAccess {
			return ErrUnsafeFullAccess
		}
		if !cfg.UnsafeNoAuth {
			return ErrUnsafeBindConfig
		}
	}
	if cfg.AllowAIFullAccess && cfg.UnsafeNoAuth && !loop {
		return ErrUnsafeFullAccess
	}
	return nil
}

func NewManager(cfg Config) (*Manager, error) {
	if err := ValidateStartup(cfg); err != nil {
		return nil, err
	}
	m := &Manager{
		cfg:           cfg,
		users:         make(map[string]*UserRecord),
		sessions:      make(map[string]*Session),
		syntheticElev: make(map[string]time.Time),
		persisted:     make(map[string]*persistedSession),
		wsTickets:     make(map[string]wsTicket),
		buckets:       make(map[string]*bucket),
	}
	if err := m.loadUsersLocked(); err != nil {
		return nil, err
	}
	if err := m.loadSessionsLocked(); err != nil {
		return nil, err
	}
	return m, nil
}

func HashPassword(plain string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	const (
		mem     uint32 = 64 * 1024
		iters   uint32 = 3
		threads uint8  = 2
		keyLen  uint32 = 32
	)
	sum := argon2.IDKey([]byte(plain), salt, iters, mem, threads, keyLen)
	return fmt.Sprintf("argon2id$v=19$m=%d,t=%d,p=%d$%s$%s",
		mem, iters, threads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(sum)), nil
}

func VerifyPassword(plain, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 5 || parts[0] != "argon2id" {
		return false
	}
	var mem, iters uint32
	var threads uint8
	if _, err := fmt.Sscanf(parts[2], "m=%d,t=%d,p=%d", &mem, &iters, &threads); err != nil {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[3])
	if err != nil {
		return false
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(want) == 0 {
		return false
	}
	got := argon2.IDKey([]byte(plain), salt, iters, mem, threads, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

func HashToken(tok string) string {
	s := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(s[:])
}

func RandomToken(nbytes int) (string, error) {
	b := make([]byte, nbytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func (m *Manager) Enabled() bool { return m.cfg.Enabled }

func (m *Manager) AllowRate(ip string) bool {
	m.rlMu.Lock()
	defer m.rlMu.Unlock()
	const (
		capTokens = 5.0
		refillPer = 5.0 / 60.0 // 5 req/min
	)
	now := time.Now()
	b, ok := m.buckets[ip]
	if !ok {
		m.buckets[ip] = &bucket{tokens: capTokens - 1.0, last: now}
		return true
	}
	elapsed := now.Sub(b.last).Seconds()
	b.tokens += elapsed * refillPer
	if b.tokens > capTokens {
		b.tokens = capTokens
	}
	b.last = now
	if b.tokens < 1.0 {
		return false
	}
	b.tokens -= 1.0
	return true
}

func (m *Manager) VerifySecret(secret string) bool {
	if !m.cfg.Enabled {
		return true
	}
	if secret == "" {
		return false
	}
	if m.cfg.PasswordHash != "" && VerifyPassword(secret, m.cfg.PasswordHash) {
		return true
	}
	if m.cfg.APITokenSHA256 != "" {
		got := HashToken(secret)
		return subtle.ConstantTimeCompare([]byte(got), []byte(strings.ToLower(m.cfg.APITokenSHA256))) == 1
	}
	return false
}

func (m *Manager) Login(ip, secret string) (*Session, error) {
	return m.LoginWithOptions(ip, secret, DefaultSessTTL, false)
}

func (m *Manager) LoginWithOptions(ip, secret string, ttl time.Duration, rememberMe bool) (*Session, error) {
	if !m.AllowRate(ip) {
		return nil, ErrRateLimited
	}
	if !m.VerifySecret(secret) {
		return nil, ErrUnauthorized
	}
	id, err := RandomToken(32)
	if err != nil {
		return nil, err
	}
	if ttl <= 0 {
		ttl = DefaultSessTTL
	}
	now := time.Now()
	s := &Session{
		ID:         id,
		Username:   "admin",
		Role:       RoleAdmin,
		AIEnabled:  true,
		RememberMe: rememberMe,
		CreatedAt:  now,
		ExpiresAt:  now.Add(ttl),
	}
	m.mu.Lock()
	m.sessions[id] = s
	if rememberMe {
		m.persistSessionLocked(s)
	}
	m.mu.Unlock()
	return s, nil
}

func (m *Manager) Logout(sid string) {
	if sid == "" {
		return
	}
	h := HashToken(sid)
	m.mu.Lock()
	delete(m.sessions, sid)
	delete(m.syntheticElev, sid)
	if _, ok := m.persisted[h]; ok {
		delete(m.persisted, h)
		_ = m.saveSessionsLocked()
	}
	m.mu.Unlock()
}

// IsSessionActive reports whether a previously authenticated session ID is still valid
// and has not expired or been logged out.
func (m *Manager) IsSessionActive(sid string) bool {
	if !m.cfg.Enabled {
		return true
	}
	if sid == "" {
		return false
	}
	if sid == "bearer" {
		return m.cfg.APITokenSHA256 != ""
	}
	if IsSyntheticSessionID(sid) {
		return false
	}
	_, ok := m.lookupOrHydrateSession(sid)
	return ok
}

func (m *Manager) SetSessionCookie(w http.ResponseWriter, s *Session) {
	ck := &http.Cookie{
		Name:     CookieName,
		Value:    s.ID,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   m.cfg.SecureCookie,
	}
	if s.RememberMe {
		ck.Expires = s.ExpiresAt
		if sec := int(time.Until(s.ExpiresAt).Seconds()); sec > 0 {
			ck.MaxAge = sec
		}
	} else {
		ck.Expires = s.ExpiresAt
	}
	http.SetCookie(w, ck)
}

func (m *Manager) ClearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     CookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   m.cfg.SecureCookie,
		MaxAge:   -1,
	})
}

func (m *Manager) AuthenticateRequest(r *http.Request) (*Session, bool) {
	if !m.cfg.Enabled {
		return &Session{ID: "local", Role: RoleLocal, AIEnabled: true, ExpiresAt: time.Now().Add(time.Hour)}, true
	}
	if ah := r.Header.Get("Authorization"); strings.HasPrefix(ah, "Bearer ") {
		tok := strings.TrimSpace(strings.TrimPrefix(ah, "Bearer "))
		if m.cfg.APITokenSHA256 != "" {
			got := HashToken(tok)
			if subtle.ConstantTimeCompare([]byte(got), []byte(strings.ToLower(m.cfg.APITokenSHA256))) == 1 {
				return &Session{ID: "bearer", Username: "admin", Role: RoleAdmin, AIEnabled: true, ExpiresAt: time.Now().Add(time.Hour)}, true
			}
		}
		if s, ok := m.lookupOrHydrateSession(tok); ok {
			return s, true
		}
	}
	if c, err := r.Cookie(CookieName); err == nil && c.Value != "" {
		if s, ok := m.lookupOrHydrateSession(c.Value); ok {
			return s, true
		}
	}
	return nil, false
}

func (m *Manager) Elevate(sid, secret string, ttl time.Duration) (time.Time, error) {
	return m.ElevateFromIP("", sid, secret, ttl)
}

func (m *Manager) ElevateFromIP(ip, sid, secret string, ttl time.Duration) (time.Time, error) {
	if !m.cfg.AllowAIFullAccess {
		return time.Time{}, errors.New("server has not enabled --allow-ai-full-access")
	}
	if strings.TrimSpace(ip) != "" && !m.AllowRate("elev:"+ip) {
		return time.Time{}, ErrRateLimited
	}
	if sid == "" {
		return time.Time{}, ErrUnauthorized
	}
	m.mu.RLock()
	existing := m.sessions[sid]
	m.mu.RUnlock()
	if existing != nil && existing.Role == RoleUser {
		return time.Time{}, ErrAdminRequired
	}
	if !IsSyntheticSessionID(sid) && existing == nil && m.cfg.Enabled {
		return time.Time{}, ErrUnauthorized
	}
	if m.cfg.Enabled {
		// When an admin password is configured alongside --token,
		// Tier 4 host-unrestricted elevation requires the admin password strictly.
		if m.cfg.PasswordHash != "" {
			if !VerifyPassword(secret, m.cfg.PasswordHash) {
				return time.Time{}, ErrUnauthorized
			}
		} else if !m.VerifySecret(secret) {
			return time.Time{}, ErrUnauthorized
		}
	}
	if ttl <= 0 || ttl > 4*time.Hour {
		ttl = DefaultElevTTL
	}
	until := time.Now().Add(ttl)
	m.mu.Lock()
	if IsSyntheticSessionID(sid) {
		// Never insert synthetic IDs ("bearer"/"local") into m.sessions so they cannot be used as auth tokens.
		m.syntheticElev[sid] = until
	} else if s, ok := m.sessions[sid]; ok {
		if s.Role == RoleUser {
			m.mu.Unlock()
			return time.Time{}, ErrAdminRequired
		}
		s.ElevatedTo = until
	} else {
		m.mu.Unlock()
		return time.Time{}, ErrUnauthorized
	}
	m.mu.Unlock()
	return until, nil
}

func (m *Manager) IsElevated(sid string) (bool, time.Time) {
	if !m.cfg.AllowAIFullAccess || sid == "" {
		return false, time.Time{}
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	if IsSyntheticSessionID(sid) {
		if until, ok := m.syntheticElev[sid]; ok && time.Now().Before(until) {
			return true, until
		}
		return false, time.Time{}
	}
	s, ok := m.sessions[sid]
	if !ok {
		return false, time.Time{}
	}
	if time.Now().Before(s.ElevatedTo) {
		return true, s.ElevatedTo
	}
	return false, time.Time{}
}

func (m *Manager) IssueWSTicket(sessID string) (string, time.Time, error) {
	tok, err := RandomToken(24)
	if err != nil {
		return "", time.Time{}, err
	}
	now := time.Now()
	exp := now.Add(WSTicketTTL)
	m.mu.Lock()
	for k, v := range m.wsTickets {
		if now.After(v.ExpiresAt) {
			delete(m.wsTickets, k)
		}
	}
	m.wsTickets[tok] = wsTicket{SessionID: sessID, ExpiresAt: exp}
	m.mu.Unlock()
	return tok, exp, nil
}

// ConsumeWSTicket validates and atomically destroys a 30-second one-time WebSocket ticket.
func (m *Manager) ConsumeWSTicket(ticket string) (*Session, bool) {
	if ticket == "" {
		return nil, false
	}
	now := time.Now()
	m.mu.Lock()
	t, ok := m.wsTickets[ticket]
	if ok {
		delete(m.wsTickets, ticket)
	}
	var sess *Session
	if ok && now.Before(t.ExpiresAt) {
		if s, sok := m.sessions[t.SessionID]; sok && now.Before(s.ExpiresAt) {
			sess = s
		} else if t.SessionID == "bearer" {
			sess = &Session{ID: t.SessionID, Username: "admin", Role: RoleAdmin, AIEnabled: true, ExpiresAt: now.Add(time.Hour)}
		} else if t.SessionID == "local" || !m.cfg.Enabled {
			sess = &Session{ID: t.SessionID, Role: RoleLocal, AIEnabled: true, ExpiresAt: now.Add(time.Hour)}
		}
	}
	m.mu.Unlock()
	if sess == nil {
		return nil, false
	}
	return sess, true
}

func (m *Manager) AllowedOrigins() []string {
	return append([]string(nil), m.cfg.AllowedOrigins...)
}

func (m *Manager) CheckOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) && u.Host != "" {
		return true
	}
	if len(m.cfg.AllowedOrigins) > 0 {
		for _, ao := range m.cfg.AllowedOrigins {
			if strings.EqualFold(strings.TrimRight(ao, "/"), strings.TrimRight(origin, "/")) {
				return true
			}
		}
		return false
	}
	return false
}

func ClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

package auth

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	RoleLocal = "local"
	RoleAdmin = "admin"
	RoleUser  = "user"

	DefaultMobileSessTTL = 7 * 24 * time.Hour
)

var (
	ErrAccountsDisabled    = errors.New("server has not enabled user accounts")
	ErrRegisterDisabled    = errors.New("account registration is disabled on this server")
	ErrInvalidUsername     = errors.New("用户名须为 3-32 位字母、数字、下划线或连字符，且以字母或数字开头")
	ErrReservedUsername    = errors.New("该用户名为系统保留名，请更换其他用户名")
	ErrInvalidPassword     = errors.New("密码长度须为 6-128 位")
	ErrUserExists          = errors.New("该用户名已被注册")
	ErrInviteNotConfigured = errors.New("服务端尚未配置 AI 邀请码（--ai-invite-code）")
	ErrInvalidInviteCode   = errors.New("邀请码无效，请核对后重试")
	ErrAIInviteRequired    = errors.New("AI 辅助编曲功能需要有效邀请码，请先输入邀请码解锁")
	ErrAdminRequired       = errors.New("仅管理员账号可执行此操作")
)

var (
	reValidUsername = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{2,31}$`)
	reservedNames   = map[string]bool{
		"admin": true, "administrator": true, "root": true, "system": true,
		"local": true, "bearer": true, "anonymous": true, "guest": true,
		"null": true, "undefined": true, "users": true, "public": true,
		"api": true, "internal": true, "tymp": true, "server": true,
	}
)

// UserRecord stores a single registered user account persisted in `.tymp-users.json` (mode 0600).
// Once AIUnlocked is set true via a valid invite code (--ai-invite-code), it stays true permanently
// even if the server later rotates the invite code.
type UserRecord struct {
	Username     string `json:"username"`
	PasswordHash string `json:"passwordHash"`
	AIUnlocked   bool   `json:"aiUnlocked"`
	AIUnlockedAt string `json:"aiUnlockedAt,omitempty"`
	CreatedAt    string `json:"createdAt"`
	LastLoginAt  string `json:"lastLoginAt,omitempty"`
}

type usersFilePayload struct {
	Version int                    `json:"version"`
	Users   map[string]*UserRecord `json:"users"`
}

// NormalizeUsername trims and lowercases a username for canonical lookup and directory scoping.
func NormalizeUsername(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

// ValidateUsername checks strict safe username rules (also safe as a single workspace subdir segment).
func ValidateUsername(raw string) (string, error) {
	u := NormalizeUsername(raw)
	if !reValidUsername.MatchString(u) {
		return "", ErrInvalidUsername
	}
	if reservedNames[u] {
		return "", ErrReservedUsername
	}
	return u, nil
}

// IsValidUsername reports whether username is already normalized and strictly valid.
func IsValidUsername(u string) bool {
	return u != "" && reValidUsername.MatchString(u) && !reservedNames[u]
}

// ValidatePassword checks basic length constraints before Argon2id hashing.
func ValidatePassword(pw string) error {
	rlen := len([]rune(pw))
	if rlen < 6 || len(pw) > 128 {
		return ErrInvalidPassword
	}
	return nil
}

func (m *Manager) loadUsersLocked() error {
	m.users = make(map[string]*UserRecord)
	if strings.TrimSpace(m.cfg.UsersFilePath) == "" {
		return nil
	}
	data, err := os.ReadFile(m.cfg.UsersFilePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read users file: %w", err)
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return nil
	}
	var payload usersFilePayload
	if err := json.Unmarshal(data, &payload); err != nil {
		return fmt.Errorf("parse users file: %w", err)
	}
	for k, rec := range payload.Users {
		if rec == nil {
			continue
		}
		norm := NormalizeUsername(rec.Username)
		if norm == "" {
			norm = NormalizeUsername(k)
		}
		if !IsValidUsername(norm) {
			continue
		}
		rec.Username = norm
		m.users[norm] = rec
	}
	return nil
}

func (m *Manager) saveUsersLocked() error {
	p := strings.TrimSpace(m.cfg.UsersFilePath)
	if p == "" {
		return ErrAccountsDisabled
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	payload := usersFilePayload{
		Version: 1,
		Users:   m.users,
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

func (m *Manager) AccountsEnabled() bool {
	return m.cfg.Enabled && strings.TrimSpace(m.cfg.UsersFilePath) != ""
}

func (m *Manager) AllowRegister() bool {
	return m.AccountsEnabled() && m.cfg.AllowRegister
}

func (m *Manager) InviteConfigured() bool {
	return strings.TrimSpace(m.cfg.AIInviteCodeSHA256) != ""
}

// VerifyInviteCode compares a user-supplied invite code in constant time against --ai-invite-code.
// Strictly separate from admin --token (APITokenSHA256) so invite codes never grant admin access.
func (m *Manager) VerifyInviteCode(code string) bool {
	want := strings.ToLower(strings.TrimSpace(m.cfg.AIInviteCodeSHA256))
	c := strings.TrimSpace(code)
	if want == "" || c == "" {
		return false
	}
	got := HashToken(c)
	return subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

// Register creates a new Argon2id-hashed user account and opens an authenticated session.
// If inviteCode is non-empty, it must match the current server --token; once verified,
// AIUnlocked is permanently stored on the user account.
func (m *Manager) Register(ip, rawUsername, password, inviteCode string, mobileTTL bool) (*Session, error) {
	ttl := DefaultSessTTL
	if mobileTTL {
		ttl = DefaultMobileSessTTL
	}
	return m.RegisterWithOptions(ip, rawUsername, password, inviteCode, ttl, false)
}

// RegisterWithOptions creates a new user account with explicit TTL and 30-day persistence policy.
func (m *Manager) RegisterWithOptions(ip, rawUsername, password, inviteCode string, ttl time.Duration, rememberMe bool) (*Session, error) {
	if !m.AccountsEnabled() {
		return nil, ErrAccountsDisabled
	}
	if !m.AllowRegister() {
		return nil, ErrRegisterDisabled
	}
	if !m.AllowRate(ip) {
		return nil, ErrRateLimited
	}
	username, err := ValidateUsername(rawUsername)
	if err != nil {
		return nil, err
	}
	if err := ValidatePassword(password); err != nil {
		return nil, err
	}

	aiUnlocked := false
	if strings.TrimSpace(inviteCode) != "" {
		if !m.InviteConfigured() {
			return nil, ErrInviteNotConfigured
		}
		if !m.VerifyInviteCode(inviteCode) {
			return nil, ErrInvalidInviteCode
		}
		aiUnlocked = true
	}

	m.mu.RLock()
	_, exists := m.users[username]
	m.mu.RUnlock()
	if exists {
		return nil, ErrUserExists
	}

	hash, err := HashPassword(password)
	if err != nil {
		return nil, err
	}
	sid, err := RandomToken(32)
	if err != nil {
		return nil, err
	}
	if ttl <= 0 {
		ttl = DefaultSessTTL
	}
	now := time.Now()
	nowStr := now.UTC().Format(time.RFC3339)

	m.mu.Lock()
	defer m.mu.Unlock()
	if _, dup := m.users[username]; dup {
		return nil, ErrUserExists
	}
	rec := &UserRecord{
		Username:     username,
		PasswordHash: hash,
		AIUnlocked:   aiUnlocked,
		CreatedAt:    nowStr,
		LastLoginAt:  nowStr,
	}
	if aiUnlocked {
		rec.AIUnlockedAt = nowStr
	}
	m.users[username] = rec
	if err := m.saveUsersLocked(); err != nil {
		delete(m.users, username)
		return nil, err
	}
	s := &Session{
		ID:         sid,
		Username:   username,
		Role:       RoleUser,
		AIEnabled:  aiUnlocked,
		RememberMe: rememberMe,
		CreatedAt:  now,
		ExpiresAt:  now.Add(ttl),
	}
	m.sessions[sid] = s
	if rememberMe {
		m.persistSessionLocked(s)
	}
	return s, nil
}

// LoginAccount authenticates a registered user by username + password.
func (m *Manager) LoginAccount(ip, rawUsername, password string, mobileTTL bool) (*Session, error) {
	ttl := DefaultSessTTL
	if mobileTTL {
		ttl = DefaultMobileSessTTL
	}
	return m.LoginAccountWithOptions(ip, rawUsername, password, ttl, false)
}

// LoginAccountWithOptions authenticates a registered user with explicit TTL and 30-day persistence policy.
func (m *Manager) LoginAccountWithOptions(ip, rawUsername, password string, ttl time.Duration, rememberMe bool) (*Session, error) {
	if !m.AccountsEnabled() {
		return nil, ErrAccountsDisabled
	}
	if !m.AllowRate(ip) {
		return nil, ErrRateLimited
	}
	username := NormalizeUsername(rawUsername)
	if username == "" || password == "" {
		return nil, ErrUnauthorized
	}

	m.mu.RLock()
	rec, ok := m.users[username]
	var hash string
	var aiUnlocked bool
	if ok && rec != nil {
		hash = rec.PasswordHash
		aiUnlocked = rec.AIUnlocked
	}
	m.mu.RUnlock()

	if !ok || !VerifyPassword(password, hash) {
		return nil, ErrUnauthorized
	}
	sid, err := RandomToken(32)
	if err != nil {
		return nil, err
	}
	if ttl <= 0 {
		ttl = DefaultSessTTL
	}
	now := time.Now()
	s := &Session{
		ID:         sid,
		Username:   username,
		Role:       RoleUser,
		AIEnabled:  aiUnlocked,
		RememberMe: rememberMe,
		CreatedAt:  now,
		ExpiresAt:  now.Add(ttl),
	}

	m.mu.Lock()
	if cur, cok := m.users[username]; cok && cur != nil {
		cur.LastLoginAt = now.UTC().Format(time.RFC3339)
		s.AIEnabled = cur.AIUnlocked
		_ = m.saveUsersLocked()
	}
	m.sessions[sid] = s
	if rememberMe {
		m.persistSessionLocked(s)
	}
	m.mu.Unlock()
	return s, nil
}

// RedeemInvite permanently unlocks AI arranging for the authenticated user account upon
// presenting the current server invite code (--token). All active sessions of that user
// are upgraded immediately without requiring re-login.
func (m *Manager) RedeemInvite(ip string, sess *Session, inviteCode string) error {
	if sess == nil {
		return ErrUnauthorized
	}
	if sess.AIEnabled {
		return nil
	}
	if !m.AllowRate(ip) {
		return ErrRateLimited
	}
	if !m.InviteConfigured() {
		return ErrInviteNotConfigured
	}
	if !m.VerifyInviteCode(inviteCode) {
		return ErrInvalidInviteCode
	}

	nowStr := time.Now().UTC().Format(time.RFC3339)
	m.mu.Lock()
	defer m.mu.Unlock()
	if sess.Role == RoleUser && sess.Username != "" {
		rec, ok := m.users[sess.Username]
		if !ok || rec == nil {
			return ErrUnauthorized
		}
		if !rec.AIUnlocked {
			rec.AIUnlocked = true
			rec.AIUnlockedAt = nowStr
			if err := m.saveUsersLocked(); err != nil {
				rec.AIUnlocked = false
				rec.AIUnlockedAt = ""
				return err
			}
		}
		for _, active := range m.sessions {
			if active.Role == RoleUser && active.Username == sess.Username {
				active.AIEnabled = true
			}
		}
		persistedDirty := false
		for _, ps := range m.persisted {
			if ps.Role == RoleUser && ps.Username == sess.Username && !ps.AIEnabled {
				ps.AIEnabled = true
				persistedDirty = true
			}
		}
		if persistedDirty {
			_ = m.saveSessionsLocked()
		}
	}
	sess.AIEnabled = true
	return nil
}

// SessionHasAI checks dynamically whether a live session ID currently has AI arranging permission.
func (m *Manager) SessionHasAI(sessID string) bool {
	if !m.cfg.Enabled || sessID == "local" || sessID == "bearer" {
		return true
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	s, ok := m.sessions[sessID]
	if !ok || time.Now().After(s.ExpiresAt) {
		return false
	}
	return s.AIEnabled
}

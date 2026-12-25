package syncclient

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/workspace"

	"github.com/gorilla/websocket"
)

const (
	DefaultServerHost = "xingxu-fz.fun"
	LegacyServerHost  = "154.8.155.71"
	DefaultServerPort = 27865
	DefaultServerURL  = "https://xingxu-fz.fun"
	LegacyServerURL   = "http://154.8.155.71:27865"
	SyncIndexFilename = ".tymp-cloud-sync.json"
	maxSyncFileBytes  = 64 << 20
)

var (
	ErrNotConnected   = errors.New("桌面端尚未连接云端服务端账号")
	ErrSyncDisabled   = errors.New("云端同步开关未开启")
	ErrConflict       = errors.New("检测到云端同步冲突（409 Conflict）")
	ErrSessionExpired = errors.New("云端登录已过期，已自动退出，请重新登录")
)

// AuthOptions controls session persistence (rememberMe) and OS-encrypted password recall.
type AuthOptions struct {
	RememberMe       *bool
	RememberPassword *bool
	UseSavedPassword bool
}

var rePrivateHost = regexp.MustCompile(`^(localhost|127\.|10\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.)`)

// NormalizeServerURL normalizes user-entered URLs, defaulting bare localhost/private LAN IPs
// and the legacy direct-IP host (154.8.155.71) to http:// and public domains (including xingxu-fz.fun) to https://.
func NormalizeServerURL(raw string) string {
	u := strings.TrimRight(strings.TrimSpace(raw), "/")
	if u == "" {
		return ""
	}
	low := strings.ToLower(u)
	if !strings.HasPrefix(low, "http://") && !strings.HasPrefix(low, "https://") {
		hostPort := strings.SplitN(low, "/", 2)[0]
		hostOnly := strings.SplitN(hostPort, ":", 2)[0]
		if hostOnly == LegacyServerHost || rePrivateHost.MatchString(hostOnly) {
			u = "http://" + u
		} else {
			u = "https://" + u
		}
	}
	return strings.TrimRight(u, "/")
}

// Config is persisted in user-private OS config dir (`cloud_sync.json`, mode 0600).
// Token and SavedPasswordEnc are NEVER serialized into HTTP status responses.
type Config struct {
	Enabled            bool         `json:"enabled"`
	AutoSyncOnSave     bool         `json:"autoSyncOnSave"`
	ServerURL          string       `json:"serverUrl"`
	Token              string       `json:"token,omitempty"`
	AuthKind           string       `json:"authKind,omitempty"` // "account" | "secret" | "token" | ""
	Username           string       `json:"username,omitempty"`
	Role               string       `json:"role,omitempty"` // "user" | "admin" | ""
	AIAccess           bool         `json:"aiAccess"`
	AIInviteConfigured bool         `json:"aiInviteConfigured"`
	RemoteWorkspace    string       `json:"remoteWorkspace,omitempty"`
	ExpiresAt          string       `json:"expiresAt,omitempty"`
	RememberMe         bool         `json:"rememberMe"`
	RememberPassword   bool         `json:"rememberPassword"`
	SavedUsername      string       `json:"savedUsername,omitempty"`
	SavedPasswordEnc   string       `json:"savedPasswordEnc,omitempty"`
	SessionExpired     bool         `json:"sessionExpired,omitempty"`
	LastSyncAt         string       `json:"lastSyncAt,omitempty"`
	LastError          string       `json:"lastError,omitempty"`
	LastSummary        *SyncSummary `json:"lastSummary,omitempty"`
}

// ConfigPatch represents user-editable preference changes.
type ConfigPatch struct {
	Enabled        *bool   `json:"enabled,omitempty"`
	AutoSyncOnSave *bool   `json:"autoSyncOnSave,omitempty"`
	ServerURL      *string `json:"serverUrl,omitempty"`
}

// Status is the secret-free view exposed to the desktop UI.
type Status struct {
	Enabled            bool           `json:"enabled"`
	AutoSyncOnSave     bool           `json:"autoSyncOnSave"`
	ServerURL          string         `json:"serverUrl"`
	Connected          bool           `json:"connected"`
	AuthKind           string         `json:"authKind,omitempty"`
	Username           string         `json:"username,omitempty"`
	Role               string         `json:"role,omitempty"`
	AIAccess           bool           `json:"aiAccess"`
	AIInviteConfigured bool           `json:"aiInviteConfigured"`
	RemoteWorkspace    string         `json:"remoteWorkspace,omitempty"`
	LocalWorkspace     string         `json:"localWorkspace,omitempty"`
	ScopeKey           string         `json:"scopeKey,omitempty"`
	ExpiresAt          string         `json:"expiresAt,omitempty"`
	RememberMe         bool           `json:"rememberMe"`
	RememberPassword   bool           `json:"rememberPassword"`
	SavedUsername      string         `json:"savedUsername,omitempty"`
	HasSavedPassword   bool           `json:"hasSavedPassword"`
	SessionExpired     bool           `json:"sessionExpired"`
	Syncing            bool           `json:"syncing"`
	LastSyncAt         string         `json:"lastSyncAt,omitempty"`
	LastError          string         `json:"lastError,omitempty"`
	LastSummary        *SyncSummary   `json:"lastSummary,omitempty"`
	Conflicts          []ConflictInfo `json:"conflicts"`
	TrackedCount       int            `json:"trackedCount"`
}

type PingResult struct {
	OK              bool            `json:"ok"`
	LatencyMs       int64           `json:"latencyMs"`
	APIVersion      int             `json:"apiVersion,omitempty"`
	Headless        bool            `json:"headless,omitempty"`
	AuthEnabled     bool            `json:"authEnabled"`
	Authenticated   bool            `json:"authenticated"`
	AccountsEnabled bool            `json:"accountsEnabled"`
	AllowRegister   bool            `json:"allowRegister"`
	Username        string          `json:"username,omitempty"`
	Role            string          `json:"role,omitempty"`
	AIAccess        bool            `json:"aiAccess,omitempty"`
	Version         string          `json:"version,omitempty"`
	Capabilities    map[string]bool `json:"capabilities,omitempty"`
	Error           string          `json:"error,omitempty"`
}

type ManifestEntry struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
	MTime  string `json:"mtime"`
}

type RemoteManifest struct {
	WorkspaceRoot string          `json:"workspaceRoot"`
	GeneratedAt   string          `json:"generatedAt"`
	Entries       []ManifestEntry `json:"entries"`
}

type ConflictInfo struct {
	Path         string `json:"path"`
	Kind         string `json:"kind"` // "modify" | "create-exists" | "delete-modified"
	ScopeKey     string `json:"scopeKey,omitempty"`
	LocalSHA256  string `json:"localSha256"`
	RemoteSHA256 string `json:"remoteSha256"`
	BaseSHA256   string `json:"baseSha256"`
	RemoteMTime  string `json:"remoteMtime,omitempty"`
	Detail       string `json:"detail,omitempty"`
}

type SyncSummary struct {
	Pushed      int            `json:"pushed"`
	Pulled      int            `json:"pulled"`
	Deleted     int            `json:"deleted"`
	MetaSynced  int            `json:"metaSynced"`
	Skipped     int            `json:"skipped"`
	Conflicts   []ConflictInfo `json:"conflicts"`
	Errors      []string       `json:"errors"`
	ChangedPath []string       `json:"changedPaths,omitempty"`
	SyncedAt    string         `json:"syncedAt"`
}

type SingleSyncResult struct {
	OK        bool          `json:"ok"`
	Path      string        `json:"path"`
	Direction string        `json:"direction"` // "push" | "pull"
	SHA256    string        `json:"sha256,omitempty"`
	Conflict  *ConflictInfo `json:"conflict,omitempty"`
	Message   string        `json:"message"`
}

type SyncRecord struct {
	Path           string `json:"path"`
	BaseSHA256     string `json:"baseSha256"`
	BaseMetaSHA256 string `json:"baseMetaSha256,omitempty"`
	RemoteMTime    string `json:"remoteMtime,omitempty"`
	UpdatedAt      string `json:"updatedAt"`
}

type indexFile struct {
	Version   int                               `json:"version"`
	Scopes    map[string]map[string]*SyncRecord `json:"scopes"`
	Conflicts map[string][]ConflictInfo         `json:"conflicts"`
}

type httpAPIError struct {
	Status        int
	Code          string
	Message       string
	CurrentSHA256 string
	MTime         string
}

func (e *httpAPIError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("HTTP %d", e.Status)
}

// NotifyFunc is called whenever cloud sync writes or removes local workspace files.
type NotifyFunc func(path, source, sha256 string)

// Manager owns the desktop app's optional cloud sync configuration, scoped baseline index,
// and serialized bidirectional sync operations against a remote `tymp-server`.
type Manager struct {
	cfgPath    string
	httpClient *http.Client
	onChange   NotifyFunc

	mu         sync.RWMutex
	cfg        Config
	syncing    bool
	wsRootFn   func() string
	onStatusCb func(Status)
	onAIEvent  func(ai.StreamEvent)

	aiStreamMu   sync.Mutex
	aiStreamStop context.CancelFunc
	aiStreamConn *websocket.Conn
	aiStreamURL  string
	aiStreamTok  string
	aiStreamGen  uint64

	syncMu sync.Mutex // serializes SyncNow / SyncSingleFile / ResolveConflict
}

// SetStatusCallback registers a callback fired whenever cloud connection/session state changes
// asynchronously (e.g. background 401 session expiry auto-logout).
func (m *Manager) SetStatusCallback(wsRootFn func() string, fn func(Status)) {
	m.mu.Lock()
	m.wsRootFn = wsRootFn
	m.onStatusCb = fn
	m.mu.Unlock()
}

func (m *Manager) emitStatus() {
	m.mu.RLock()
	cb := m.onStatusCb
	wsFn := m.wsRootFn
	m.mu.RUnlock()
	if cb == nil {
		return
	}
	wsRoot := ""
	if wsFn != nil {
		wsRoot = wsFn()
	}
	cb(m.buildStatus(wsRoot))
}

func isExpiredTime(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		t, err = time.Parse(time.RFC3339Nano, s)
		if err != nil {
			return false
		}
	}
	return !time.Now().Before(t)
}

// handleSessionExpired atomically clears an expired/revoked session token while preserving
// ServerURL and any user-opted-in RememberPassword encrypted credentials for 1-click re-login.
func (m *Manager) handleSessionExpired(expectedURL, expectedToken, reason string) bool {
	if strings.TrimSpace(expectedToken) == "" {
		return false
	}
	m.mu.Lock()
	if strings.TrimSpace(m.cfg.Token) == "" ||
		!strings.EqualFold(m.cfg.ServerURL, expectedURL) ||
		m.cfg.Token != expectedToken {
		m.mu.Unlock()
		return false
	}
	if strings.TrimSpace(reason) == "" {
		reason = ErrSessionExpired.Error()
	}
	m.cfg.Token = ""
	m.cfg.AuthKind = ""
	m.cfg.Username = ""
	m.cfg.Role = ""
	m.cfg.AIAccess = false
	m.cfg.RemoteWorkspace = ""
	m.cfg.ExpiresAt = ""
	m.cfg.Enabled = false
	m.cfg.SessionExpired = true
	m.cfg.LastError = reason
	_ = m.saveConfigLocked()
	m.mu.Unlock()
	m.StopAIStream()
	m.emitStatus()
	return true
}

// DefaultConfigPath returns `<UserConfigDir>/TympStudio/cloud_sync.json`.
func DefaultConfigPath() string {
	dir, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(dir) == "" {
		home, _ := os.UserHomeDir()
		dir = filepath.Join(home, ".config")
	}
	return filepath.Join(dir, "TympStudio", "cloud_sync.json")
}

func NewManager(cfgPath string, onChange NotifyFunc) *Manager {
	if strings.TrimSpace(cfgPath) == "" {
		cfgPath = DefaultConfigPath()
	}
	m := &Manager{
		cfgPath: cfgPath,
		httpClient: &http.Client{
			Timeout: 25 * time.Second,
		},
		onChange: onChange,
		cfg: Config{
			Enabled:        false,
			AutoSyncOnSave: true,
			RememberMe:     true,
			ServerURL:      DefaultServerURL,
		},
	}
	m.loadConfig()
	return m
}

func (m *Manager) loadConfig() {
	b, err := os.ReadFile(m.cfgPath)
	if err != nil || len(bytes.TrimSpace(b)) == 0 {
		return
	}
	var c Config
	if json.Unmarshal(b, &c) != nil {
		return
	}
	if strings.TrimSpace(c.ServerURL) == "" {
		c.ServerURL = DefaultServerURL
	} else {
		c.ServerURL = NormalizeServerURL(c.ServerURL)
		if strings.EqualFold(c.ServerURL, LegacyServerURL) {
			c.ServerURL = DefaultServerURL
			m.mu.Lock()
			m.cfg = c
			_ = m.saveConfigLocked()
			m.mu.Unlock()
			return
		}
	}
	m.mu.Lock()
	m.cfg = c
	m.mu.Unlock()
}

func (m *Manager) saveConfigLocked() error {
	if strings.TrimSpace(m.cfgPath) == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(m.cfgPath), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(m.cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := m.cfgPath + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, m.cfgPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Chmod(m.cfgPath, 0o600)
	return nil
}

// BuildScopeKey uniquely identifies a remote sync target (server URL + account username + remote workspace root).
func BuildScopeKey(serverURL, username, remoteWs string) string {
	u := strings.ToLower(NormalizeServerURL(serverURL))
	un := strings.ToLower(strings.TrimSpace(username))
	ws := strings.ToLower(strings.TrimRight(strings.ReplaceAll(strings.TrimSpace(remoteWs), "\\", "/"), "/"))
	parts := []string{u}
	if un != "" {
		parts = append(parts, "u:"+un)
	}
	if ws != "" {
		parts = append(parts, ws)
	}
	return strings.Join(parts, "|")
}

func loadIndex(wsRoot string) *indexFile {
	idx := &indexFile{
		Version:   1,
		Scopes:    make(map[string]map[string]*SyncRecord),
		Conflicts: make(map[string][]ConflictInfo),
	}
	if strings.TrimSpace(wsRoot) == "" {
		return idx
	}
	b, err := os.ReadFile(filepath.Join(wsRoot, SyncIndexFilename))
	if err != nil || len(bytes.TrimSpace(b)) == 0 {
		return idx
	}
	_ = json.Unmarshal(b, idx)
	if idx.Scopes == nil {
		idx.Scopes = make(map[string]map[string]*SyncRecord)
	}
	if idx.Conflicts == nil {
		idx.Conflicts = make(map[string][]ConflictInfo)
	}
	// Transparently carry over legacy direct-IP default scope baselines to the ICP-filed HTTPS domain.
	legacyPrefix := strings.ToLower(LegacyServerURL)
	newPrefix := strings.ToLower(DefaultServerURL)
	for k, recs := range idx.Scopes {
		if k == legacyPrefix || strings.HasPrefix(k, legacyPrefix+"|") {
			migratedKey := newPrefix + strings.TrimPrefix(k, legacyPrefix)
			if _, exists := idx.Scopes[migratedKey]; !exists && len(recs) > 0 {
				cp := make(map[string]*SyncRecord, len(recs))
				for p, r := range recs {
					if r != nil {
						rc := *r
						cp[p] = &rc
					}
				}
				idx.Scopes[migratedKey] = cp
			}
		}
	}
	for k, list := range idx.Conflicts {
		if k == legacyPrefix || strings.HasPrefix(k, legacyPrefix+"|") {
			migratedKey := newPrefix + strings.TrimPrefix(k, legacyPrefix)
			if _, exists := idx.Conflicts[migratedKey]; !exists && len(list) > 0 {
				cp := make([]ConflictInfo, len(list))
				for i, ci := range list {
					ci.ScopeKey = migratedKey
					cp[i] = ci
				}
				idx.Conflicts[migratedKey] = cp
			}
		}
	}
	idx.Version = 1
	return idx
}

func saveIndex(wsRoot string, idx *indexFile) error {
	if strings.TrimSpace(wsRoot) == "" {
		return nil
	}
	p := filepath.Join(wsRoot, SyncIndexFilename)
	b, err := json.MarshalIndent(idx, "", "  ")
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

func setConflict(idx *indexFile, scope string, ci ConflictInfo) {
	ci.ScopeKey = scope
	cur := idx.Conflicts[scope]
	next := make([]ConflictInfo, 0, len(cur)+1)
	for _, x := range cur {
		if x.Path != ci.Path {
			next = append(next, x)
		}
	}
	next = append(next, ci)
	idx.Conflicts[scope] = next
}

func clearConflict(idx *indexFile, scope, rel string) {
	cur := idx.Conflicts[scope]
	if len(cur) == 0 {
		return
	}
	next := make([]ConflictInfo, 0, len(cur))
	for _, x := range cur {
		if x.Path != rel {
			next = append(next, x)
		}
	}
	if len(next) == 0 {
		delete(idx.Conflicts, scope)
	} else {
		idx.Conflicts[scope] = next
	}
}

func (m *Manager) Status(wsRoot string) Status {
	m.mu.RLock()
	curURL := m.cfg.ServerURL
	curTok := m.cfg.Token
	curExp := m.cfg.ExpiresAt
	m.mu.RUnlock()

	if strings.TrimSpace(curTok) != "" && isExpiredTime(curExp) {
		m.handleSessionExpired(curURL, curTok, ErrSessionExpired.Error())
	}
	return m.buildStatus(wsRoot)
}

func (m *Manager) buildStatus(wsRoot string) Status {
	m.mu.RLock()
	c := m.cfg
	syncing := m.syncing
	m.mu.RUnlock()

	scope := ""
	if c.ServerURL != "" && (c.Token != "" || c.Username != "") {
		scope = BuildScopeKey(c.ServerURL, c.Username, c.RemoteWorkspace)
	}
	var conflicts []ConflictInfo
	tracked := 0
	if wsRoot != "" && scope != "" {
		idx := loadIndex(wsRoot)
		if recs, ok := idx.Scopes[scope]; ok {
			tracked = len(recs)
		}
		if cs, ok := idx.Conflicts[scope]; ok {
			conflicts = append([]ConflictInfo(nil), cs...)
		}
	}
	if conflicts == nil {
		conflicts = []ConflictInfo{}
	}
	return Status{
		Enabled:            c.Enabled,
		AutoSyncOnSave:     c.AutoSyncOnSave,
		ServerURL:          c.ServerURL,
		Connected:          strings.TrimSpace(c.Token) != "",
		AuthKind:           c.AuthKind,
		Username:           c.Username,
		Role:               c.Role,
		AIAccess:           c.AIAccess,
		AIInviteConfigured: c.AIInviteConfigured,
		RemoteWorkspace:    c.RemoteWorkspace,
		LocalWorkspace:     wsRoot,
		ScopeKey:           scope,
		ExpiresAt:          c.ExpiresAt,
		RememberMe:         c.RememberMe,
		RememberPassword:   c.RememberPassword,
		SavedUsername:      c.SavedUsername,
		HasSavedPassword:   strings.TrimSpace(c.SavedPasswordEnc) != "",
		SessionExpired:     c.SessionExpired,
		Syncing:            syncing,
		LastSyncAt:         c.LastSyncAt,
		LastError:          c.LastError,
		LastSummary:        c.LastSummary,
		Conflicts:          conflicts,
		TrackedCount:       tracked,
	}
}

func (m *Manager) UpdateConfig(wsRoot string, patch ConfigPatch) (Status, error) {
	urlChanged := false
	m.mu.Lock()
	if patch.ServerURL != nil {
		norm := NormalizeServerURL(*patch.ServerURL)
		if norm == "" {
			norm = DefaultServerURL
		}
		if !strings.EqualFold(norm, m.cfg.ServerURL) {
			urlChanged = true
			// Clear old credentials AND saved passwords whenever target server URL changes so secrets NEVER leak across hosts!
			m.cfg.ServerURL = norm
			m.cfg.Token = ""
			m.cfg.AuthKind = ""
			m.cfg.Username = ""
			m.cfg.Role = ""
			m.cfg.AIAccess = false
			m.cfg.RemoteWorkspace = ""
			m.cfg.ExpiresAt = ""
			m.cfg.Enabled = false
			m.cfg.SessionExpired = false
			m.cfg.RememberPassword = false
			m.cfg.SavedUsername = ""
			m.cfg.SavedPasswordEnc = ""
			m.cfg.LastError = ""
		}
	}
	if patch.AutoSyncOnSave != nil {
		m.cfg.AutoSyncOnSave = *patch.AutoSyncOnSave
	}
	if patch.Enabled != nil {
		if *patch.Enabled && strings.TrimSpace(m.cfg.Token) == "" {
			m.mu.Unlock()
			if urlChanged {
				m.StopAIStream()
			}
			return m.Status(wsRoot), ErrNotConnected
		}
		m.cfg.Enabled = *patch.Enabled
	}
	err := m.saveConfigLocked()
	m.mu.Unlock()
	if urlChanged {
		m.StopAIStream()
	}
	return m.Status(wsRoot), err
}

func (m *Manager) doJSON(ctx context.Context, baseURL, token, method, path string, headers map[string]string, body any, out any) error {
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(baseURL, "/")+path, rdr)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if strings.TrimSpace(token) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(token))
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxSyncFileBytes+4<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 300 {
		var ej struct {
			Error         string `json:"error"`
			Code          string `json:"code"`
			CurrentSHA256 string `json:"currentSha256"`
			MTime         string `json:"mtime"`
		}
		_ = json.Unmarshal(raw, &ej)
		msg := ej.Error
		if msg == "" {
			msg = strings.TrimSpace(string(raw))
		}
		// Automatically tear down fake-logged-in state when an authenticated request gets 401!
		if resp.StatusCode == http.StatusUnauthorized &&
			strings.TrimSpace(token) != "" &&
			!strings.HasPrefix(path, "/api/v1/auth/login") &&
			!strings.HasPrefix(path, "/api/v1/auth/register") &&
			!strings.HasPrefix(path, "/api/v1/ai/elevate") {
			if m.handleSessionExpired(baseURL, token, ErrSessionExpired.Error()) {
				return ErrSessionExpired
			}
		}
		return &httpAPIError{
			Status:        resp.StatusCode,
			Code:          ej.Code,
			Message:       msg,
			CurrentSHA256: ej.CurrentSHA256,
			MTime:         ej.MTime,
		}
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) Ping(ctx context.Context, rawURL string) *PingResult {
	m.mu.RLock()
	curURL := m.cfg.ServerURL
	curTok := m.cfg.Token
	m.mu.RUnlock()

	target := NormalizeServerURL(rawURL)
	if target == "" {
		target = curURL
	}
	tok := ""
	if strings.EqualFold(target, curURL) {
		tok = curTok
	}
	pctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	t0 := time.Now()
	var doc struct {
		OK              bool            `json:"ok"`
		APIVersion      int             `json:"apiVersion"`
		Headless        bool            `json:"headless"`
		AuthEnabled     bool            `json:"authEnabled"`
		Authenticated   bool            `json:"authenticated"`
		AccountsEnabled bool            `json:"accountsEnabled"`
		AllowRegister   bool            `json:"allowRegister"`
		Username        string          `json:"username"`
		Role            string          `json:"role"`
		AIAccess        bool            `json:"aiAccess"`
		Version         string          `json:"version"`
		Capabilities    map[string]bool `json:"capabilities"`
	}
	err := m.doJSON(pctx, target, tok, http.MethodGet, "/api/v1/ping", nil, nil, &doc)
	ms := time.Since(t0).Milliseconds()
	if ms < 1 {
		ms = 1
	}
	if err != nil {
		return &PingResult{OK: false, LatencyMs: ms, Error: err.Error()}
	}
	if strings.EqualFold(target, curURL) && strings.TrimSpace(curTok) != "" && doc.AuthEnabled && !doc.Authenticated {
		m.handleSessionExpired(curURL, curTok, ErrSessionExpired.Error())
	}
	return &PingResult{
		OK:              doc.OK,
		LatencyMs:       ms,
		APIVersion:      doc.APIVersion,
		Headless:        doc.Headless,
		AuthEnabled:     doc.AuthEnabled,
		Authenticated:   doc.Authenticated,
		AccountsEnabled: doc.AccountsEnabled,
		AllowRegister:   doc.AllowRegister,
		Username:        doc.Username,
		Role:            doc.Role,
		AIAccess:        doc.AIAccess,
		Version:         doc.Version,
		Capabilities:    doc.Capabilities,
	}
}

func (m *Manager) resolveURL(rawURL string) string {
	norm := NormalizeServerURL(rawURL)
	if norm != "" {
		return norm
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.cfg.ServerURL != "" {
		return m.cfg.ServerURL
	}
	return DefaultServerURL
}

// VerifySession actively checks whether the currently saved desktop cloud session is still valid.
// Makes zero network calls when disconnected; on network outage, preserves local state (never false-logouts).
func (m *Manager) VerifySession(ctx context.Context, wsRoot string) Status {
	m.mu.RLock()
	c := m.cfg
	m.mu.RUnlock()

	if strings.TrimSpace(c.Token) == "" {
		return m.Status(wsRoot)
	}
	if isExpiredTime(c.ExpiresAt) {
		m.handleSessionExpired(c.ServerURL, c.Token, ErrSessionExpired.Error())
		return m.Status(wsRoot)
	}
	vctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var astat struct {
		AuthEnabled        bool   `json:"authEnabled"`
		Authenticated      bool   `json:"authenticated"`
		Username           string `json:"username"`
		Role               string `json:"role"`
		AIAccess           bool   `json:"aiAccess"`
		AIInviteConfigured bool   `json:"aiInviteConfigured"`
	}
	err := m.doJSON(vctx, c.ServerURL, c.Token, http.MethodGet, "/api/v1/auth/status", nil, nil, &astat)
	if err != nil {
		// 401 already cleared via handleSessionExpired in doJSON; network outages stay untouched.
		return m.Status(wsRoot)
	}
	if astat.AuthEnabled && !astat.Authenticated {
		m.handleSessionExpired(c.ServerURL, c.Token, ErrSessionExpired.Error())
		return m.Status(wsRoot)
	}
	if astat.Authenticated {
		m.mu.Lock()
		if strings.EqualFold(m.cfg.ServerURL, c.ServerURL) && m.cfg.Token == c.Token {
			changed := false
			if astat.Username != "" && m.cfg.Username != astat.Username {
				m.cfg.Username = astat.Username
				changed = true
			}
			if astat.Role != "" && m.cfg.Role != astat.Role {
				m.cfg.Role = astat.Role
				changed = true
			}
			if m.cfg.AIAccess != astat.AIAccess {
				m.cfg.AIAccess = astat.AIAccess
				changed = true
			}
			if m.cfg.AIInviteConfigured != astat.AIInviteConfigured {
				m.cfg.AIInviteConfigured = astat.AIInviteConfigured
				changed = true
			}
			if m.cfg.SessionExpired {
				m.cfg.SessionExpired = false
				changed = true
			}
			if changed {
				_ = m.saveConfigLocked()
			}
		}
		m.mu.Unlock()
	}
	return m.Status(wsRoot)
}

// ClearSavedPassword immediately wipes the DPAPI/AES-GCM encrypted remembered password on disk.
func (m *Manager) ClearSavedPassword(wsRoot string) (Status, error) {
	m.mu.Lock()
	m.cfg.RememberPassword = false
	m.cfg.SavedPasswordEnc = ""
	err := m.saveConfigLocked()
	m.mu.Unlock()
	m.emitStatus()
	return m.Status(wsRoot), err
}

func resolveAuthOptions(opts []AuthOptions) (rememberMe bool, rememberPw *bool, useSaved bool) {
	rememberMe = true
	if len(opts) == 0 {
		return rememberMe, nil, false
	}
	o := opts[0]
	if o.RememberMe != nil {
		rememberMe = *o.RememberMe
	}
	return rememberMe, o.RememberPassword, o.UseSavedPassword
}

func (m *Manager) finishAuthConnect(ctx context.Context, wsRoot, baseURL, token, authKind, username, role, expiresAt string, aiAccess bool, rememberMe bool, rememberPw *bool, rawPassword string) (Status, error) {
	// Fetch remote workspace root & authoritative auth status so scopeKey is pinned immediately!
	remoteWs := ""
	inviteCfg := true
	var astat struct {
		Authenticated      bool   `json:"authenticated"`
		Username           string `json:"username"`
		Role               string `json:"role"`
		AIAccess           bool   `json:"aiAccess"`
		AIInviteConfigured bool   `json:"aiInviteConfigured"`
	}
	if err := m.doJSON(ctx, baseURL, token, http.MethodGet, "/api/v1/auth/status", nil, nil, &astat); err == nil {
		if astat.Username != "" {
			username = astat.Username
		}
		if astat.Role != "" {
			role = astat.Role
		}
		aiAccess = astat.AIAccess
		inviteCfg = astat.AIInviteConfigured
	}
	var sys struct {
		WorkspaceRoot string `json:"workspaceRoot"`
	}
	if err := m.doJSON(ctx, baseURL, token, http.MethodGet, "/api/v1/system", nil, nil, &sys); err == nil {
		remoteWs = sys.WorkspaceRoot
	}

	var encPw string
	var encErr error
	if authKind == "account" && rememberPw != nil && *rememberPw && rawPassword != "" {
		encPw, encErr = protectSecret(m.cfgPath, rawPassword)
	}

	m.mu.Lock()
	urlChanged := !strings.EqualFold(m.cfg.ServerURL, baseURL)
	m.cfg.ServerURL = baseURL
	m.cfg.Token = token
	m.cfg.AuthKind = authKind
	m.cfg.Username = username
	m.cfg.Role = role
	m.cfg.AIAccess = aiAccess
	m.cfg.AIInviteConfigured = inviteCfg
	m.cfg.RemoteWorkspace = remoteWs
	m.cfg.ExpiresAt = expiresAt
	m.cfg.RememberMe = rememberMe
	m.cfg.SessionExpired = false
	m.cfg.Enabled = true
	m.cfg.LastError = ""
	if urlChanged {
		m.cfg.SavedPasswordEnc = ""
		m.cfg.SavedUsername = ""
		m.cfg.RememberPassword = false
	}
	if authKind == "account" {
		if username != "" {
			m.cfg.SavedUsername = username
		}
		if rememberPw != nil {
			if *rememberPw {
				if encErr == nil && encPw != "" {
					m.cfg.RememberPassword = true
					m.cfg.SavedPasswordEnc = encPw
				}
			} else {
				m.cfg.RememberPassword = false
				m.cfg.SavedPasswordEnc = ""
			}
		}
	}
	err := m.saveConfigLocked()
	m.mu.Unlock()
	m.StopAIStream()
	m.emitStatus()
	return m.Status(wsRoot), err
}

func (m *Manager) LoginAccount(ctx context.Context, wsRoot, rawURL, username, password string, opts ...AuthOptions) (Status, error) {
	baseURL := m.resolveURL(rawURL)
	rememberMe, rememberPw, useSaved := resolveAuthOptions(opts)
	trimmedUser := strings.TrimSpace(username)

	if password == "" && useSaved {
		m.mu.RLock()
		savedURL := m.cfg.ServerURL
		savedUser := m.cfg.SavedUsername
		savedEnc := m.cfg.SavedPasswordEnc
		m.mu.RUnlock()
		if savedEnc == "" || !strings.EqualFold(savedURL, baseURL) || (trimmedUser != "" && !strings.EqualFold(savedUser, trimmedUser)) {
			return m.Status(wsRoot), errors.New("未找到与当前服务端和账号匹配的已保存密码，请手动输入密码")
		}
		if trimmedUser == "" {
			trimmedUser = savedUser
		}
		dec, err := unprotectSecret(m.cfgPath, savedEnc)
		if err != nil {
			return m.Status(wsRoot), err
		}
		password = dec
	}

	var resp struct {
		OK        bool   `json:"ok"`
		Token     string `json:"token"`
		ExpiresAt string `json:"expiresAt"`
		Username  string `json:"username"`
		Role      string `json:"role"`
		AIAccess  bool   `json:"aiAccess"`
	}
	if err := m.doJSON(ctx, baseURL, "", http.MethodPost, "/api/v1/auth/login", nil, map[string]any{
		"username":   trimmedUser,
		"password":   password,
		"mode":       "token",
		"rememberMe": rememberMe,
	}, &resp); err != nil {
		return m.Status(wsRoot), err
	}
	if !resp.OK || resp.Token == "" {
		return m.Status(wsRoot), errors.New("服务端未返回有效会话令牌")
	}
	return m.finishAuthConnect(ctx, wsRoot, baseURL, resp.Token, "account", resp.Username, resp.Role, resp.ExpiresAt, resp.AIAccess, rememberMe, rememberPw, password)
}

func (m *Manager) RegisterAccount(ctx context.Context, wsRoot, rawURL, username, password, inviteCode string, opts ...AuthOptions) (Status, error) {
	baseURL := m.resolveURL(rawURL)
	rememberMe, rememberPw, _ := resolveAuthOptions(opts)
	payload := map[string]any{
		"username":   strings.TrimSpace(username),
		"password":   password,
		"mode":       "token",
		"rememberMe": rememberMe,
	}
	if strings.TrimSpace(inviteCode) != "" {
		payload["inviteCode"] = strings.TrimSpace(inviteCode)
	}
	var resp struct {
		OK        bool   `json:"ok"`
		Token     string `json:"token"`
		ExpiresAt string `json:"expiresAt"`
		Username  string `json:"username"`
		Role      string `json:"role"`
		AIAccess  bool   `json:"aiAccess"`
	}
	if err := m.doJSON(ctx, baseURL, "", http.MethodPost, "/api/v1/auth/register", nil, payload, &resp); err != nil {
		return m.Status(wsRoot), err
	}
	if !resp.OK || resp.Token == "" {
		return m.Status(wsRoot), errors.New("服务端未返回有效会话令牌")
	}
	return m.finishAuthConnect(ctx, wsRoot, baseURL, resp.Token, "account", resp.Username, resp.Role, resp.ExpiresAt, resp.AIAccess, rememberMe, rememberPw, password)
}

func (m *Manager) LoginSecret(ctx context.Context, wsRoot, rawURL, secret string, staticToken bool, opts ...AuthOptions) (Status, error) {
	baseURL := m.resolveURL(rawURL)
	rememberMe, _, _ := resolveAuthOptions(opts)
	sec := strings.TrimSpace(secret)
	if sec == "" {
		return m.Status(wsRoot), errors.New("请输入管理员密码或 API Token")
	}
	if staticToken {
		var st struct {
			AuthEnabled   bool   `json:"authEnabled"`
			Authenticated bool   `json:"authenticated"`
			Username      string `json:"username"`
			Role          string `json:"role"`
			AIAccess      bool   `json:"aiAccess"`
		}
		if err := m.doJSON(ctx, baseURL, sec, http.MethodGet, "/api/v1/auth/status", nil, nil, &st); err != nil {
			return m.Status(wsRoot), err
		}
		if st.AuthEnabled && !st.Authenticated {
			return m.Status(wsRoot), errors.New("Token 无效或已过期")
		}
		return m.finishAuthConnect(ctx, wsRoot, baseURL, sec, "token", st.Username, st.Role, "", st.AIAccess, true, nil, "")
	}
	var resp struct {
		OK        bool   `json:"ok"`
		Token     string `json:"token"`
		ExpiresAt string `json:"expiresAt"`
		Username  string `json:"username"`
		Role      string `json:"role"`
		AIAccess  bool   `json:"aiAccess"`
	}
	if err := m.doJSON(ctx, baseURL, "", http.MethodPost, "/api/v1/auth/login", nil, map[string]any{
		"secret":     sec,
		"mode":       "token",
		"rememberMe": rememberMe,
	}, &resp); err != nil {
		return m.Status(wsRoot), err
	}
	if !resp.OK || resp.Token == "" {
		return m.Status(wsRoot), errors.New("服务端未返回有效会话令牌")
	}
	return m.finishAuthConnect(ctx, wsRoot, baseURL, resp.Token, "secret", resp.Username, resp.Role, resp.ExpiresAt, resp.AIAccess, rememberMe, nil, "")
}

func (m *Manager) RedeemInvite(ctx context.Context, wsRoot, inviteCode string) (Status, error) {
	m.mu.RLock()
	baseURL := m.cfg.ServerURL
	tok := m.cfg.Token
	m.mu.RUnlock()
	if tok == "" {
		return m.Status(wsRoot), ErrNotConnected
	}
	var resp struct {
		OK       bool   `json:"ok"`
		AIAccess bool   `json:"aiAccess"`
		Username string `json:"username"`
	}
	if err := m.doJSON(ctx, baseURL, tok, http.MethodPost, "/api/v1/auth/redeem-invite", nil, map[string]string{
		"inviteCode": strings.TrimSpace(inviteCode),
	}, &resp); err != nil {
		return m.Status(wsRoot), err
	}
	m.mu.Lock()
	if resp.OK && resp.AIAccess {
		m.cfg.AIAccess = true
	}
	if resp.Username != "" {
		m.cfg.Username = resp.Username
	}
	_ = m.saveConfigLocked()
	m.mu.Unlock()
	m.emitStatus()
	return m.Status(wsRoot), nil
}

func (m *Manager) Logout(ctx context.Context, wsRoot string) (Status, error) {
	m.mu.RLock()
	baseURL := m.cfg.ServerURL
	tok := m.cfg.Token
	kind := m.cfg.AuthKind
	m.mu.RUnlock()
	if baseURL != "" && tok != "" && kind != "token" {
		lctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		_ = m.doJSON(lctx, baseURL, tok, http.MethodPost, "/api/v1/auth/logout", nil, nil, nil)
		cancel()
	}
	m.mu.Lock()
	m.cfg.Token = ""
	m.cfg.AuthKind = ""
	m.cfg.Username = ""
	m.cfg.Role = ""
	m.cfg.AIAccess = false
	m.cfg.RemoteWorkspace = ""
	m.cfg.ExpiresAt = ""
	m.cfg.Enabled = false
	m.cfg.SessionExpired = false
	m.cfg.LastError = ""
	err := m.saveConfigLocked()
	m.mu.Unlock()
	m.StopAIStream()
	m.emitStatus()
	return m.Status(wsRoot), err
}

func (m *Manager) snapshotConn() (Config, error) {
	m.mu.RLock()
	c := m.cfg
	m.mu.RUnlock()
	if strings.TrimSpace(c.ServerURL) == "" || strings.TrimSpace(c.Token) == "" {
		return Config{}, ErrNotConnected
	}
	if isExpiredTime(c.ExpiresAt) {
		m.handleSessionExpired(c.ServerURL, c.Token, ErrSessionExpired.Error())
		return Config{}, ErrSessionExpired
	}
	return c, nil
}

func (m *Manager) ListRemoteFiles(ctx context.Context) (*RemoteManifest, error) {
	c, err := m.snapshotConn()
	if err != nil {
		return nil, err
	}
	var man RemoteManifest
	if err := m.doJSON(ctx, c.ServerURL, c.Token, http.MethodGet, "/api/v1/sync/manifest", nil, nil, &man); err != nil {
		return nil, err
	}
	if man.Entries == nil {
		man.Entries = []ManifestEntry{}
	}
	return &man, nil
}

func sha256File(abs string) (string, error) {
	f, err := os.Open(abs)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func scanLocalWorkspace(root string) (scores map[string]string, metas map[string]string) {
	scores = make(map[string]string)
	metas = make(map[string]string)
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if p != root && (strings.HasPrefix(name, ".") || name == "node_modules" || name == "opt") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(name, ".") {
			return nil
		}
		low := strings.ToLower(name)
		isScore := strings.HasSuffix(low, ".tymp")
		isMeta := strings.HasSuffix(low, ".tympproj.json")
		if !isScore && !isMeta {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil || info.Size() > maxSyncFileBytes {
			return nil
		}
		sha, serr := sha256File(p)
		if serr != nil {
			return nil
		}
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			return nil
		}
		slash := filepath.ToSlash(rel)
		if isScore {
			scores[slash] = sha
		} else {
			baseRel := strings.TrimSuffix(slash, ".tympproj.json")
			metas[baseRel] = sha
		}
		return nil
	})
	return scores, metas
}

type remoteOpenResp struct {
	Path    string                 `json:"path"`
	Content string                 `json:"content"`
	SHA256  string                 `json:"sha256"`
	Meta    *workspace.ProjectMeta `json:"meta"`
}

func (m *Manager) fetchRemoteRaw(ctx context.Context, c Config, rel string) (*remoteOpenResp, error) {
	q := "/api/v1/file?raw=1&path=" + url.QueryEscape(rel)
	var out remoteOpenResp
	if err := m.doJSON(ctx, c.ServerURL, c.Token, http.MethodGet, q, nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (m *Manager) pushRemoteFile(ctx context.Context, c Config, remoteWs, rel, content, reason, expectedSHA string, createOnly, force bool) (string, error) {
	hdr := map[string]string{}
	body := map[string]any{
		"path":          rel,
		"content":       content,
		"reason":        reason,
		"workspaceRoot": remoteWs,
	}
	if force {
		body["force"] = true
	} else if createOnly {
		body["createOnly"] = true
		hdr["If-None-Match"] = "*"
	} else if expectedSHA != "" {
		body["expectedSha256"] = expectedSHA
		hdr["If-Match"] = `"` + expectedSHA + `"`
	}
	var resp struct {
		OK     bool   `json:"ok"`
		SHA256 string `json:"sha256"`
	}
	if err := m.doJSON(ctx, c.ServerURL, c.Token, http.MethodPut, "/api/v1/file", hdr, body, &resp); err != nil {
		return "", err
	}
	return resp.SHA256, nil
}

func (m *Manager) pushRemoteMeta(ctx context.Context, c Config, remoteWs, rel string, meta *workspace.ProjectMeta) error {
	if meta == nil {
		return nil
	}
	return m.doJSON(ctx, c.ServerURL, c.Token, http.MethodPut, "/api/v1/file/meta", nil, map[string]any{
		"path":          rel,
		"meta":          meta,
		"workspaceRoot": remoteWs,
	}, nil)
}

func (m *Manager) deleteRemoteFile(ctx context.Context, c Config, remoteWs, rel, expectedSHA string) error {
	q := url.Values{}
	q.Set("path", rel)
	if expectedSHA != "" {
		q.Set("expectedSha256", expectedSHA)
	}
	if remoteWs != "" {
		q.Set("workspaceRoot", remoteWs)
	}
	hdr := map[string]string{}
	if expectedSHA != "" {
		hdr["If-Match"] = `"` + expectedSHA + `"`
	}
	return m.doJSON(ctx, c.ServerURL, c.Token, http.MethodDelete, "/api/v1/file?"+q.Encode(), hdr, nil, nil)
}

func (m *Manager) localMetaSHA(store *workspace.Store, rel string) string {
	p, err := store.SafePath(rel + ".tympproj.json")
	if err != nil {
		return ""
	}
	sha, err := sha256File(p)
	if err != nil {
		return ""
	}
	return sha
}

func (m *Manager) setRemoteWsIfSame(c Config, remoteWs string) {
	if remoteWs == "" {
		return
	}
	m.mu.Lock()
	if strings.EqualFold(m.cfg.ServerURL, c.ServerURL) && m.cfg.Token == c.Token {
		m.cfg.RemoteWorkspace = remoteWs
		_ = m.saveConfigLocked()
	}
	m.mu.Unlock()
}

// SyncNow performs full 3-way bidirectional sync between local disk workspace `store`
// and the connected remote `tymp-server` account workspace.
func (m *Manager) SyncNow(ctx context.Context, store *workspace.Store) (*SyncSummary, error) {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	c, err := m.snapshotConn()
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	m.syncing = true
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.syncing = false
		m.mu.Unlock()
	}()

	var man RemoteManifest
	if err := m.doJSON(ctx, c.ServerURL, c.Token, http.MethodGet, "/api/v1/sync/manifest", nil, nil, &man); err != nil {
		m.recordSyncResult(c, nil, err.Error())
		return nil, err
	}
	remoteWs := man.WorkspaceRoot
	if remoteWs == "" {
		remoteWs = c.RemoteWorkspace
	}
	m.setRemoteWsIfSame(c, remoteWs)

	scope := BuildScopeKey(c.ServerURL, c.Username, remoteWs)
	wsRoot := store.Root()
	idx := loadIndex(wsRoot)
	recs := idx.Scopes[scope]
	if recs == nil {
		recs = make(map[string]*SyncRecord)
		idx.Scopes[scope] = recs
	}

	remoteScores := make(map[string]ManifestEntry)
	remoteMetas := make(map[string]ManifestEntry)
	for _, e := range man.Entries {
		p := filepath.ToSlash(strings.TrimPrefix(strings.TrimSpace(e.Path), "./"))
		low := strings.ToLower(p)
		if strings.HasSuffix(low, ".tymp") {
			remoteScores[p] = e
		} else if strings.HasSuffix(low, ".tympproj.json") {
			remoteMetas[strings.TrimSuffix(p, ".tympproj.json")] = e
		}
	}

	localScores, localMetas := scanLocalWorkspace(wsRoot)

	pathSet := make(map[string]struct{}, len(localScores)+len(remoteScores)+len(recs))
	for p := range localScores {
		pathSet[p] = struct{}{}
	}
	for p := range remoteScores {
		pathSet[p] = struct{}{}
	}
	for p := range recs {
		pathSet[p] = struct{}{}
	}
	allPaths := make([]string, 0, len(pathSet))
	for p := range pathSet {
		allPaths = append(allPaths, p)
	}
	sort.Strings(allPaths)

	nowStr := time.Now().UTC().Format(time.RFC3339)
	summary := &SyncSummary{
		Conflicts: []ConflictInfo{},
		Errors:    []string{},
		SyncedAt:  nowStr,
	}

	for _, rel := range allPaths {
		locSha, hasLoc := localScores[rel]
		remEnt, hasRem := remoteScores[rel]
		rec := recs[rel]
		baseSha := ""
		baseMetaSha := ""
		if rec != nil {
			baseSha = rec.BaseSHA256
			baseMetaSha = rec.BaseMetaSHA256
		}
		locMetaSha := localMetas[rel]
		remMetaSha := remoteMetas[rel].SHA256

		switch {
		case hasLoc && hasRem:
			if locSha == remEnt.SHA256 {
				// Body identical — reconcile optional sidecar metadata safely
				nextMetaBase := baseMetaSha
				if locMetaSha != "" && locMetaSha != baseMetaSha && (remMetaSha == "" || remMetaSha == baseMetaSha) {
					if pm, lerr := store.LoadMeta(rel); lerr == nil && pm != nil {
						if perr := m.pushRemoteMeta(ctx, c, remoteWs, rel, pm); perr != nil {
							if errors.Is(perr, ErrSessionExpired) {
								_ = saveIndex(wsRoot, idx)
								return nil, ErrSessionExpired
							}
							summary.Errors = append(summary.Errors, fmt.Sprintf("推送元数据 %s 失败: %v", rel, perr))
						} else {
							nextMetaBase = locMetaSha
							summary.MetaSynced++
						}
					}
				} else if remMetaSha != "" && remMetaSha != baseMetaSha && (locMetaSha == "" || locMetaSha == baseMetaSha) {
					if opened, ferr := m.fetchRemoteRaw(ctx, c, rel); ferr == nil && opened.Meta != nil {
						if serr := store.SaveMeta(rel, opened.Meta); serr == nil {
							nextMetaBase = remMetaSha
							summary.MetaSynced++
							summary.ChangedPath = append(summary.ChangedPath, rel)
						}
					}
				} else if remMetaSha != "" && locMetaSha == remMetaSha {
					nextMetaBase = remMetaSha
				}
				recs[rel] = &SyncRecord{
					Path:           rel,
					BaseSHA256:     locSha,
					BaseMetaSHA256: nextMetaBase,
					RemoteMTime:    remEnt.MTime,
					UpdatedAt:      nowStr,
				}
				clearConflict(idx, scope, rel)
				summary.Skipped++
				continue
			}

			if baseSha != "" && locSha == baseSha && remEnt.SHA256 != baseSha {
				// Remote advanced cleanly -> pull with local snapshot backup
				opened, ferr := m.fetchRemoteRaw(ctx, c, rel)
				if ferr != nil {
					if errors.Is(ferr, ErrSessionExpired) {
						_ = saveIndex(wsRoot, idx)
						return nil, ErrSessionExpired
					}
					summary.Errors = append(summary.Errors, fmt.Sprintf("拉取 %s 失败: %v", rel, ferr))
					continue
				}
				newSha, werr := store.AtomicWriteIfMatch(rel, opened.Content, locSha, true, "cloud-pull")
				if werr != nil {
					var ce *workspace.ConflictError
					if errors.As(werr, &ce) {
						ci := ConflictInfo{
							Path:         rel,
							Kind:         "modify",
							LocalSHA256:  ce.CurrentSHA,
							RemoteSHA256: remEnt.SHA256,
							BaseSHA256:   baseSha,
							RemoteMTime:  remEnt.MTime,
							Detail:       "拉取云端修改期间本地文件已变更",
						}
						setConflict(idx, scope, ci)
						summary.Conflicts = append(summary.Conflicts, ci)
						continue
					}
					summary.Errors = append(summary.Errors, fmt.Sprintf("写入本地 %s 失败: %v", rel, werr))
					continue
				}
				nextMetaBase := baseMetaSha
				if opened.Meta != nil && (locMetaSha == "" || locMetaSha == baseMetaSha) {
					if store.SaveMeta(rel, opened.Meta) == nil {
						nextMetaBase = remMetaSha
					}
				}
				recs[rel] = &SyncRecord{
					Path:           rel,
					BaseSHA256:     newSha,
					BaseMetaSHA256: nextMetaBase,
					RemoteMTime:    remEnt.MTime,
					UpdatedAt:      nowStr,
				}
				clearConflict(idx, scope, rel)
				summary.Pulled++
				summary.ChangedPath = append(summary.ChangedPath, rel)
				if m.onChange != nil {
					m.onChange(rel, "cloud-sync", newSha)
				}
				continue
			}

			if baseSha != "" && remEnt.SHA256 == baseSha && locSha != baseSha {
				// Local advanced cleanly -> push with If-Match CAS
				txt, _, rerr := store.ReadFile(rel)
				if rerr != nil {
					summary.Errors = append(summary.Errors, fmt.Sprintf("读取本地 %s 失败: %v", rel, rerr))
					continue
				}
				newSha, perr := m.pushRemoteFile(ctx, c, remoteWs, rel, txt, "desktop-sync", baseSha, false, false)
				if perr != nil {
					if errors.Is(perr, ErrSessionExpired) {
						_ = saveIndex(wsRoot, idx)
						return nil, ErrSessionExpired
					}
					var ae *httpAPIError
					if errors.As(perr, &ae) && ae.Status == http.StatusConflict {
						ci := ConflictInfo{
							Path:         rel,
							Kind:         "modify",
							LocalSHA256:  locSha,
							RemoteSHA256: ae.CurrentSHA256,
							BaseSHA256:   baseSha,
							RemoteMTime:  ae.MTime,
							Detail:       "推送期间云端版本已更新",
						}
						setConflict(idx, scope, ci)
						summary.Conflicts = append(summary.Conflicts, ci)
					} else {
						summary.Errors = append(summary.Errors, fmt.Sprintf("推送 %s 失败: %v", rel, perr))
					}
					continue
				}
				nextMetaBase := baseMetaSha
				if locMetaSha != "" && locMetaSha != baseMetaSha {
					if pm, lerr := store.LoadMeta(rel); lerr == nil && pm != nil {
						if m.pushRemoteMeta(ctx, c, remoteWs, rel, pm) == nil {
							nextMetaBase = locMetaSha
							summary.MetaSynced++
						}
					}
				}
				recs[rel] = &SyncRecord{
					Path:           rel,
					BaseSHA256:     newSha,
					BaseMetaSHA256: nextMetaBase,
					RemoteMTime:    nowStr,
					UpdatedAt:      nowStr,
				}
				clearConflict(idx, scope, rel)
				summary.Pushed++
				continue
			}

			// Both changed or never synced before with different contents -> surface conflict!
			kind := "modify"
			detail := "电脑端与云端均已修改此乐谱"
			if baseSha == "" {
				kind = "create-exists"
				detail = "电脑端与云端存在内容不同的同名乐谱（未建立同步基线），已拒绝静默覆盖"
			}
			ci := ConflictInfo{
				Path:         rel,
				Kind:         kind,
				LocalSHA256:  locSha,
				RemoteSHA256: remEnt.SHA256,
				BaseSHA256:   baseSha,
				RemoteMTime:  remEnt.MTime,
				Detail:       detail,
			}
			setConflict(idx, scope, ci)
			summary.Conflicts = append(summary.Conflicts, ci)

		case hasLoc && !hasRem:
			if baseSha == "" {
				// New local file -> atomic createOnly (If-None-Match: *)
				txt, _, rerr := store.ReadFile(rel)
				if rerr != nil {
					summary.Errors = append(summary.Errors, fmt.Sprintf("读取本地 %s 失败: %v", rel, rerr))
					continue
				}
				newSha, perr := m.pushRemoteFile(ctx, c, remoteWs, rel, txt, "desktop-sync-new", "", true, false)
				if perr != nil {
					if errors.Is(perr, ErrSessionExpired) {
						_ = saveIndex(wsRoot, idx)
						return nil, ErrSessionExpired
					}
					var ae *httpAPIError
					if errors.As(perr, &ae) && ae.Status == http.StatusConflict {
						ci := ConflictInfo{
							Path:         rel,
							Kind:         "create-exists",
							LocalSHA256:  locSha,
							RemoteSHA256: ae.CurrentSHA256,
							BaseSHA256:   "",
							RemoteMTime:  ae.MTime,
							Detail:       "云端已存在同名文件，已保护原稿",
						}
						setConflict(idx, scope, ci)
						summary.Conflicts = append(summary.Conflicts, ci)
					} else {
						summary.Errors = append(summary.Errors, fmt.Sprintf("上传新文件 %s 失败: %v", rel, perr))
					}
					continue
				}
				nextMetaBase := ""
				if locMetaSha != "" {
					if pm, lerr := store.LoadMeta(rel); lerr == nil && pm != nil {
						if m.pushRemoteMeta(ctx, c, remoteWs, rel, pm) == nil {
							nextMetaBase = locMetaSha
							summary.MetaSynced++
						}
					}
				}
				recs[rel] = &SyncRecord{
					Path:           rel,
					BaseSHA256:     newSha,
					BaseMetaSHA256: nextMetaBase,
					RemoteMTime:    nowStr,
					UpdatedAt:      nowStr,
				}
				clearConflict(idx, scope, rel)
				summary.Pushed++
				continue
			}

			if locSha == baseSha {
				// Deleted remotely while untouched locally -> unconditionally snapshot backup then CAS-delete local
				_ = store.SaveSnapshot(rel, "cloud-remote-delete")
				if derr := store.DeleteFileIfMatch(rel, locSha); derr != nil && !errors.Is(derr, workspace.ErrNotFound) {
					var ce *workspace.ConflictError
					if errors.As(derr, &ce) {
						// Local file was modified while SyncNow was in flight -> protect local edit as conflict!
						ci := ConflictInfo{
							Path:         rel,
							Kind:         "delete-modified",
							LocalSHA256:  ce.CurrentSHA,
							RemoteSHA256: "",
							BaseSHA256:   baseSha,
							Detail:       "同步删除期间本地文件已变更，已保留本地编辑",
						}
						setConflict(idx, scope, ci)
						summary.Conflicts = append(summary.Conflicts, ci)
						continue
					}
					summary.Errors = append(summary.Errors, fmt.Sprintf("同步删除本地 %s 失败: %v", rel, derr))
					continue
				}
				delete(recs, rel)
				clearConflict(idx, scope, rel)
				summary.Deleted++
				summary.ChangedPath = append(summary.ChangedPath, rel)
				if m.onChange != nil {
					m.onChange(rel, "cloud-delete", "")
				}
				continue
			}

			// Deleted remotely while modified locally -> protect local edit via conflict!
			ci := ConflictInfo{
				Path:         rel,
				Kind:         "delete-modified",
				LocalSHA256:  locSha,
				RemoteSHA256: "",
				BaseSHA256:   baseSha,
				Detail:       "云端已删除该文件，但电脑端有未同步修改",
			}
			setConflict(idx, scope, ci)
			summary.Conflicts = append(summary.Conflicts, ci)

		case !hasLoc && hasRem:
			if baseSha == "" {
				// New remote file -> pull down safely
				opened, ferr := m.fetchRemoteRaw(ctx, c, rel)
				if ferr != nil {
					if errors.Is(ferr, ErrSessionExpired) {
						_ = saveIndex(wsRoot, idx)
						return nil, ErrSessionExpired
					}
					summary.Errors = append(summary.Errors, fmt.Sprintf("拉取新文件 %s 失败: %v", rel, ferr))
					continue
				}
				newSha, werr := store.AtomicWrite(rel, opened.Content, false, "cloud-pull")
				if werr != nil {
					summary.Errors = append(summary.Errors, fmt.Sprintf("写入本地 %s 失败: %v", rel, werr))
					continue
				}
				nextMetaBase := ""
				if opened.Meta != nil && remMetaSha != "" {
					if store.SaveMeta(rel, opened.Meta) == nil {
						nextMetaBase = remMetaSha
					}
				}
				recs[rel] = &SyncRecord{
					Path:           rel,
					BaseSHA256:     newSha,
					BaseMetaSHA256: nextMetaBase,
					RemoteMTime:    remEnt.MTime,
					UpdatedAt:      nowStr,
				}
				clearConflict(idx, scope, rel)
				summary.Pulled++
				summary.ChangedPath = append(summary.ChangedPath, rel)
				if m.onChange != nil {
					m.onChange(rel, "cloud-sync", newSha)
				}
				continue
			}

			if remEnt.SHA256 == baseSha {
				// Deleted locally while untouched remotely -> conditional DELETE If-Match
				if derr := m.deleteRemoteFile(ctx, c, remoteWs, rel, baseSha); derr != nil {
					if errors.Is(derr, ErrSessionExpired) {
						_ = saveIndex(wsRoot, idx)
						return nil, ErrSessionExpired
					}
					var ae *httpAPIError
					if errors.As(derr, &ae) && ae.Status == http.StatusConflict {
						ci := ConflictInfo{
							Path:         rel,
							Kind:         "delete-modified",
							LocalSHA256:  "",
							RemoteSHA256: ae.CurrentSHA256,
							BaseSHA256:   baseSha,
							RemoteMTime:  ae.MTime,
							Detail:       "本地已删除该文件，但云端版本已修改",
						}
						setConflict(idx, scope, ci)
						summary.Conflicts = append(summary.Conflicts, ci)
					} else {
						summary.Errors = append(summary.Errors, fmt.Sprintf("同步删除云端 %s 失败: %v", rel, derr))
					}
					continue
				}
				delete(recs, rel)
				clearConflict(idx, scope, rel)
				summary.Deleted++
				continue
			}

			// Deleted locally while modified remotely -> conflict!
			ci := ConflictInfo{
				Path:         rel,
				Kind:         "delete-modified",
				LocalSHA256:  "",
				RemoteSHA256: remEnt.SHA256,
				BaseSHA256:   baseSha,
				RemoteMTime:  remEnt.MTime,
				Detail:       "本地已删除该文件，但云端已更新",
			}
			setConflict(idx, scope, ci)
			summary.Conflicts = append(summary.Conflicts, ci)

		default:
			// Gone on both sides
			delete(recs, rel)
			clearConflict(idx, scope, rel)
		}
	}

	if serr := saveIndex(wsRoot, idx); serr != nil {
		summary.Errors = append(summary.Errors, fmt.Sprintf("保存同步索引失败: %v", serr))
	}

	errMsg := ""
	if len(summary.Errors) > 0 {
		errMsg = strings.Join(summary.Errors, "; ")
	}
	m.recordSyncResult(c, summary, errMsg)
	return summary, nil
}

// SyncSingleFile pushes or pulls a single `.tymp` score without syncing unrelated local files.
func (m *Manager) SyncSingleFile(ctx context.Context, store *workspace.Store, rawRel, direction string, force bool) (*SingleSyncResult, error) {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	c, err := m.snapshotConn()
	if err != nil {
		return nil, err
	}
	rel := filepath.ToSlash(strings.TrimPrefix(strings.TrimSpace(rawRel), "./"))
	if rel == "" {
		return nil, errors.New("path is required")
	}
	if _, err := store.SafePath(rel); err != nil {
		return nil, err
	}

	remoteWs := c.RemoteWorkspace
	if remoteWs == "" {
		var sys struct {
			WorkspaceRoot string `json:"workspaceRoot"`
		}
		if err := m.doJSON(ctx, c.ServerURL, c.Token, http.MethodGet, "/api/v1/system", nil, nil, &sys); err == nil && sys.WorkspaceRoot != "" {
			remoteWs = sys.WorkspaceRoot
			m.setRemoteWsIfSame(c, remoteWs)
		}
	}
	scope := BuildScopeKey(c.ServerURL, c.Username, remoteWs)
	wsRoot := store.Root()
	idx := loadIndex(wsRoot)
	recs := idx.Scopes[scope]
	if recs == nil {
		recs = make(map[string]*SyncRecord)
		idx.Scopes[scope] = recs
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)

	switch strings.ToLower(strings.TrimSpace(direction)) {
	case "push":
		txt, locSha, err := store.ReadFile(rel)
		if err != nil {
			return nil, err
		}
		rec := recs[rel]
		baseSha := ""
		if rec != nil {
			baseSha = rec.BaseSHA256
		}
		createOnly := baseSha == "" && !force
		newSha, perr := m.pushRemoteFile(ctx, c, remoteWs, rel, txt, "desktop-push", baseSha, createOnly, force)
		if perr != nil {
			var ae *httpAPIError
			if errors.As(perr, &ae) && ae.Status == http.StatusConflict {
				kind := "modify"
				detail := "云端版本已变化，已保护远端内容"
				if createOnly || ae.Code == "file_exists" {
					kind = "create-exists"
					detail = "云端已存在同名文件，已拒绝静默覆盖"
				}
				ci := ConflictInfo{
					Path:         rel,
					Kind:         kind,
					LocalSHA256:  locSha,
					RemoteSHA256: ae.CurrentSHA256,
					BaseSHA256:   baseSha,
					RemoteMTime:  ae.MTime,
					Detail:       detail,
				}
				setConflict(idx, scope, ci)
				_ = saveIndex(wsRoot, idx)
				return &SingleSyncResult{
					OK:        false,
					Path:      rel,
					Direction: "push",
					Conflict:  &ci,
					Message:   detail,
				}, ErrConflict
			}
			return nil, perr
		}
		metaSha := m.localMetaSHA(store, rel)
		if metaSha != "" {
			if pm, lerr := store.LoadMeta(rel); lerr == nil && pm != nil {
				_ = m.pushRemoteMeta(ctx, c, remoteWs, rel, pm)
			}
		}
		recs[rel] = &SyncRecord{
			Path:           rel,
			BaseSHA256:     newSha,
			BaseMetaSHA256: metaSha,
			RemoteMTime:    nowStr,
			UpdatedAt:      nowStr,
		}
		clearConflict(idx, scope, rel)
		_ = saveIndex(wsRoot, idx)
		m.mu.Lock()
		if strings.EqualFold(m.cfg.ServerURL, c.ServerURL) && m.cfg.Token == c.Token {
			m.cfg.LastSyncAt = nowStr
			m.cfg.LastError = ""
			_ = m.saveConfigLocked()
		}
		m.mu.Unlock()
		return &SingleSyncResult{
			OK:        true,
			Path:      rel,
			Direction: "push",
			SHA256:    newSha,
			Message:   fmt.Sprintf("已推送 %s 到云端", rel),
		}, nil

	case "pull":
		opened, err := m.fetchRemoteRaw(ctx, c, rel)
		if err != nil {
			return nil, err
		}
		rec := recs[rel]
		baseSha := ""
		if rec != nil {
			baseSha = rec.BaseSHA256
		}
		if _, locSha, rerr := store.ReadFile(rel); rerr == nil && !force {
			if locSha != opened.SHA256 && (baseSha == "" || locSha != baseSha) {
				kind := "modify"
				detail := "本地文件有未同步改动，拉取将覆盖本地版本（已拦截）"
				if baseSha == "" {
					kind = "create-exists"
					detail = "本地已存在内容不同的同名文件（已拦截）"
				}
				ci := ConflictInfo{
					Path:         rel,
					Kind:         kind,
					LocalSHA256:  locSha,
					RemoteSHA256: opened.SHA256,
					BaseSHA256:   baseSha,
					Detail:       detail,
				}
				setConflict(idx, scope, ci)
				_ = saveIndex(wsRoot, idx)
				return &SingleSyncResult{
					OK:        false,
					Path:      rel,
					Direction: "pull",
					Conflict:  &ci,
					Message:   detail,
				}, ErrConflict
			}
		}
		newSha, err := store.AtomicWrite(rel, opened.Content, true, "cloud-pull")
		if err != nil {
			return nil, err
		}
		if opened.Meta != nil {
			_ = store.SaveMeta(rel, opened.Meta)
		}
		metaSha := m.localMetaSHA(store, rel)
		recs[rel] = &SyncRecord{
			Path:           rel,
			BaseSHA256:     newSha,
			BaseMetaSHA256: metaSha,
			RemoteMTime:    nowStr,
			UpdatedAt:      nowStr,
		}
		clearConflict(idx, scope, rel)
		_ = saveIndex(wsRoot, idx)
		if m.onChange != nil {
			m.onChange(rel, "cloud-sync", newSha)
		}
		return &SingleSyncResult{
			OK:        true,
			Path:      rel,
			Direction: "pull",
			SHA256:    newSha,
			Message:   fmt.Sprintf("已从云端拉取 %s（旧版已自动快照）", rel),
		}, nil

	default:
		return nil, fmt.Errorf("invalid direction %q (expected push or pull)", direction)
	}
}

// ResolveConflict resolves a recorded 3-way conflict with choice: "keep-local" | "use-remote" | "save-copy".
func (m *Manager) ResolveConflict(ctx context.Context, store *workspace.Store, rawRel, choice string) (Status, error) {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	c, err := m.snapshotConn()
	if err != nil {
		return m.Status(store.Root()), err
	}
	rel := filepath.ToSlash(strings.TrimPrefix(strings.TrimSpace(rawRel), "./"))
	wsRoot := store.Root()
	scope := BuildScopeKey(c.ServerURL, c.Username, c.RemoteWorkspace)
	idx := loadIndex(wsRoot)
	recs := idx.Scopes[scope]
	if recs == nil {
		recs = make(map[string]*SyncRecord)
		idx.Scopes[scope] = recs
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)

	var target *ConflictInfo
	for i := range idx.Conflicts[scope] {
		if idx.Conflicts[scope][i].Path == rel {
			cp := idx.Conflicts[scope][i]
			target = &cp
			break
		}
	}

	switch choice {
	case "keep-local":
		if target != nil && target.Kind == "delete-modified" && target.LocalSHA256 == "" {
			// User deleted locally and confirms deleting the modified remote version
			if err := m.deleteRemoteFile(ctx, c, c.RemoteWorkspace, rel, ""); err != nil {
				return m.Status(wsRoot), err
			}
			delete(recs, rel)
			clearConflict(idx, scope, rel)
			_ = saveIndex(wsRoot, idx)
			return m.Status(wsRoot), nil
		}
		txt, _, err := store.ReadFile(rel)
		if err != nil {
			return m.Status(wsRoot), err
		}
		newSha, err := m.pushRemoteFile(ctx, c, c.RemoteWorkspace, rel, txt, "desktop-resolve-local", "", false, true)
		if err != nil {
			return m.Status(wsRoot), err
		}
		metaSha := m.localMetaSHA(store, rel)
		if metaSha != "" {
			if pm, lerr := store.LoadMeta(rel); lerr == nil && pm != nil {
				_ = m.pushRemoteMeta(ctx, c, c.RemoteWorkspace, rel, pm)
			}
		}
		recs[rel] = &SyncRecord{Path: rel, BaseSHA256: newSha, BaseMetaSHA256: metaSha, RemoteMTime: nowStr, UpdatedAt: nowStr}
		clearConflict(idx, scope, rel)
		_ = saveIndex(wsRoot, idx)
		return m.Status(wsRoot), nil

	case "use-remote":
		if target != nil && target.Kind == "delete-modified" && target.RemoteSHA256 == "" {
			// Remote deleted and user agrees to remove local (unconditional snapshot first!)
			_ = store.SaveSnapshot(rel, "cloud-resolve-delete")
			_ = store.DeleteFile(rel)
			delete(recs, rel)
			clearConflict(idx, scope, rel)
			_ = saveIndex(wsRoot, idx)
			if m.onChange != nil {
				m.onChange(rel, "cloud-delete", "")
			}
			return m.Status(wsRoot), nil
		}
		opened, err := m.fetchRemoteRaw(ctx, c, rel)
		if err != nil {
			return m.Status(wsRoot), err
		}
		newSha, err := store.AtomicWrite(rel, opened.Content, true, "cloud-resolve-remote")
		if err != nil {
			return m.Status(wsRoot), err
		}
		if opened.Meta != nil {
			_ = store.SaveMeta(rel, opened.Meta)
		}
		recs[rel] = &SyncRecord{
			Path:           rel,
			BaseSHA256:     newSha,
			BaseMetaSHA256: m.localMetaSHA(store, rel),
			RemoteMTime:    nowStr,
			UpdatedAt:      nowStr,
		}
		clearConflict(idx, scope, rel)
		_ = saveIndex(wsRoot, idx)
		if m.onChange != nil {
			m.onChange(rel, "cloud-sync", newSha)
		}
		return m.Status(wsRoot), nil

	case "save-copy":
		if orig, _, rerr := store.ReadFile(rel); rerr == nil {
			ext := filepath.Ext(rel)
			stem := strings.TrimSuffix(rel, ext)
			copyRel := fmt.Sprintf("%s_conflict_%s%s", stem, time.Now().Format("20060102_150405"), ext)
			if _, werr := store.AtomicWrite(copyRel, orig, false, "cloud-conflict-copy"); werr != nil {
				return m.Status(wsRoot), werr
			}
		}
		opened, err := m.fetchRemoteRaw(ctx, c, rel)
		if err != nil {
			return m.Status(wsRoot), err
		}
		newSha, err := store.AtomicWrite(rel, opened.Content, true, "cloud-resolve-remote")
		if err != nil {
			return m.Status(wsRoot), err
		}
		if opened.Meta != nil {
			_ = store.SaveMeta(rel, opened.Meta)
		}
		recs[rel] = &SyncRecord{
			Path:           rel,
			BaseSHA256:     newSha,
			BaseMetaSHA256: m.localMetaSHA(store, rel),
			RemoteMTime:    nowStr,
			UpdatedAt:      nowStr,
		}
		clearConflict(idx, scope, rel)
		_ = saveIndex(wsRoot, idx)
		if m.onChange != nil {
			m.onChange(rel, "cloud-sync", newSha)
		}
		return m.Status(wsRoot), nil

	default:
		return m.Status(wsRoot), fmt.Errorf("invalid conflict choice %q", choice)
	}
}

// AutoPushFileIfTracked pushes a saved file in the background when cloud sync + autoSyncOnSave are enabled
// and the file is already part of the active workspace/account sync index (prevents silently uploading
// unrelated private files inside sample_workspace before the user explicitly pushes or runs SyncNow!).
func (m *Manager) AutoPushFileIfTracked(store *workspace.Store, rawRel string) {
	m.mu.RLock()
	c := m.cfg
	m.mu.RUnlock()
	if !c.Enabled || !c.AutoSyncOnSave || strings.TrimSpace(c.Token) == "" || store == nil {
		return
	}
	rel := filepath.ToSlash(strings.TrimPrefix(strings.TrimSpace(rawRel), "./"))
	if !strings.HasSuffix(strings.ToLower(rel), ".tymp") {
		return
	}
	scope := BuildScopeKey(c.ServerURL, c.Username, c.RemoteWorkspace)
	idx := loadIndex(store.Root())
	if _, tracked := idx.Scopes[scope][rel]; !tracked {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, err := m.SyncSingleFile(ctx, store, rel, "push", false); err != nil {
			m.mu.Lock()
			if strings.EqualFold(m.cfg.ServerURL, c.ServerURL) && m.cfg.Token == c.Token {
				m.cfg.LastError = fmt.Sprintf("自动推送 %s: %v", rel, err)
				_ = m.saveConfigLocked()
			}
			m.mu.Unlock()
		}
	}()
}

// RecordMirrorBaseline advances the sync index BaseSHA256 when a Cloud AI edit is mirrored
// onto the local desktop workspace so the next manual/auto save does not trigger a false 409.
func (m *Manager) RecordMirrorBaseline(store *workspace.Store, rawRel, newSHA string) {
	if store == nil || strings.TrimSpace(rawRel) == "" || strings.TrimSpace(newSHA) == "" {
		return
	}
	m.syncMu.Lock()
	defer m.syncMu.Unlock()
	m.mu.RLock()
	c := m.cfg
	m.mu.RUnlock()
	if !c.Enabled || strings.TrimSpace(c.Token) == "" {
		return
	}
	rel := filepath.ToSlash(strings.TrimPrefix(strings.TrimSpace(rawRel), "./"))
	scope := BuildScopeKey(c.ServerURL, c.Username, c.RemoteWorkspace)
	idx := loadIndex(store.Root())
	if idx.Scopes[scope] == nil {
		idx.Scopes[scope] = make(map[string]*SyncRecord)
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)
	rec := idx.Scopes[scope][rel]
	if rec == nil {
		idx.Scopes[scope][rel] = &SyncRecord{
			Path:        rel,
			BaseSHA256:  newSHA,
			RemoteMTime: nowStr,
			UpdatedAt:   nowStr,
		}
	} else {
		rec.BaseSHA256 = newSHA
		rec.RemoteMTime = nowStr
		rec.UpdatedAt = nowStr
	}
	clearConflict(idx, scope, rel)
	_ = saveIndex(store.Root(), idx)
}

// AutoPushMetaIfTracked pushes updated sidecar metadata (lyric drafts / mixer) for already-tracked scores.
func (m *Manager) AutoPushMetaIfTracked(store *workspace.Store, rawRel string) {
	m.mu.RLock()
	c := m.cfg
	m.mu.RUnlock()
	if !c.Enabled || !c.AutoSyncOnSave || strings.TrimSpace(c.Token) == "" || store == nil {
		return
	}
	rel := filepath.ToSlash(strings.TrimPrefix(strings.TrimSpace(rawRel), "./"))
	origScope := BuildScopeKey(c.ServerURL, c.Username, c.RemoteWorkspace)
	idx := loadIndex(store.Root())
	if _, tracked := idx.Scopes[origScope][rel]; !tracked {
		return
	}
	go func() {
		m.syncMu.Lock()
		defer m.syncMu.Unlock()
		// Re-read active config inside syncMu so logout/server switch cannot push stale credentials.
		m.mu.RLock()
		live := m.cfg
		m.mu.RUnlock()
		if !live.Enabled || !live.AutoSyncOnSave || strings.TrimSpace(live.Token) == "" {
			return
		}
		liveScope := BuildScopeKey(live.ServerURL, live.Username, live.RemoteWorkspace)
		if liveScope != origScope || live.Token != c.Token {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		pm, err := store.LoadMeta(rel)
		if err != nil || pm == nil {
			return
		}
		if err := m.pushRemoteMeta(ctx, live, live.RemoteWorkspace, rel, pm); err == nil {
			curIdx := loadIndex(store.Root())
			if rec := curIdx.Scopes[liveScope][rel]; rec != nil {
				rec.BaseMetaSHA256 = m.localMetaSHA(store, rel)
				rec.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
				_ = saveIndex(store.Root(), curIdx)
			}
		}
	}()
}

func (m *Manager) recordSyncResult(c Config, sum *SyncSummary, errMsg string) {
	m.mu.Lock()
	if strings.EqualFold(m.cfg.ServerURL, c.ServerURL) && m.cfg.Token == c.Token {
		if sum != nil {
			m.cfg.LastSyncAt = sum.SyncedAt
			m.cfg.LastSummary = sum
		}
		m.cfg.LastError = errMsg
		_ = m.saveConfigLocked()
	}
	m.mu.Unlock()
}

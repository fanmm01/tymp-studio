package server

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
	"tymp-studio/internal/svs"
	"tymp-studio/internal/syncclient"
	"tymp-studio/internal/workspace"

	"github.com/gorilla/websocket"
)

// APIVersion identifies the long-term stable HTTP/WebSocket protocol served under /api/v1/.
// Changes within v1 are strictly additive and backward-compatible across desktop/mobile client releases.
const APIVersion = 1

type HTTPServer struct {
	svc            *app.Service
	staticFS       fs.FS
	mux            *http.ServeMux
	upgrader       websocket.Upgrader
	wsMu           sync.Mutex
	wsClients      map[*wsConn]struct{}
	unsubEvent     func()
	desktopToken   string
	releasesDir    string
	publicBaseURL  string
	onDesktopDirty func(dirty bool, filePath string)
	onDesktopClose func()
}

// SetDesktopToken enables strict Origin CORS + per-session token verification
// for the desktop mode internal 127.0.0.1 loopback server.
func (s *HTTPServer) SetDesktopToken(tok string) {
	s.desktopToken = tok
}

// SetDesktopCloseHooks wires the Wails desktop unsaved-exit confirmation endpoints
// (`/api/v1/desktop/dirty` and `/api/v1/desktop/confirm-close`).
func (s *HTTPServer) SetDesktopCloseHooks(onDirty func(dirty bool, filePath string), onClose func()) {
	s.onDesktopDirty = onDirty
	s.onDesktopClose = onClose
}

type wsConn struct {
	c      *websocket.Conn
	sessID string
	owner  string // empty for admin/local, normalized username for RoleUser
	mu     sync.Mutex
}

func (w *wsConn) sendJSON(v any) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = w.c.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return w.c.WriteJSON(v)
}

func New(svc *app.Service, staticFS fs.FS) *HTTPServer {
	s := &HTTPServer{
		svc:       svc,
		staticFS:  staticFS,
		mux:       http.NewServeMux(),
		wsClients: make(map[*wsConn]struct{}),
	}
	s.upgrader = websocket.Upgrader{
		ReadBufferSize:  4096,
		WriteBufferSize: 16384,
		CheckOrigin: func(r *http.Request) bool {
			return svc.Auth.CheckOrigin(r)
		},
	}
	s.unsubEvent = svc.Subscribe(func(ev app.Event) {
		s.broadcastWS(ev)
	})
	s.routes()
	return s
}

func (s *HTTPServer) Close() {
	if s.unsubEvent != nil {
		s.unsubEvent()
	}
}

func isAllowedDesktopOrigin(origin string) bool {
	if origin == "" {
		return false
	}
	low := strings.ToLower(strings.TrimRight(origin, "/"))
	return low == "http://wails.localhost" ||
		low == "https://wails.localhost" ||
		low == "wails://wails" ||
		strings.HasPrefix(low, "http://wails.localhost:") ||
		strings.HasPrefix(low, "http://127.0.0.1:") ||
		strings.HasPrefix(low, "http://localhost:")
}

func isAllowedDesktopHost(host string) bool {
	if host == "" {
		return true
	}
	h := host
	if sh, _, err := net.SplitHostPort(host); err == nil {
		h = sh
	}
	h = strings.Trim(strings.ToLower(strings.TrimSpace(h)), "[]")
	return h == "wails.localhost" || auth.IsLoopbackAddr(h)
}

func auditSessionLabel(sess *auth.Session) string {
	if sess == nil {
		return ""
	}
	fp := auth.SessionFingerprint(sess.ID)
	if sess.Username != "" {
		return sess.Role + ":" + sess.Username + ":" + fp
	}
	return sess.Role + ":" + fp
}

func (s *HTTPServer) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		if strings.HasPrefix(r.URL.Path, "/api/v1/") {
			w.Header().Set("X-Tymp-API-Version", fmt.Sprintf("%d", APIVersion))
		}
		if s.desktopToken != "" {
			if orig := r.Header.Get("Origin"); isAllowedDesktopOrigin(orig) {
				w.Header().Set("Access-Control-Allow-Origin", orig)
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, If-Match, If-None-Match, X-Tymp-Desktop-Token, X-Filename, X-Parts, X-Target-Path, Range")
				w.Header().Set("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag, X-Tymp-SVS-Cache, X-Tymp-SVS-Singer")
				w.Header().Set("Access-Control-Allow-Credentials", "true")
				w.Header().Set("Vary", "Origin")
			}
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			// Unconditionally require desktop token & loopback Host on ALL /api/ requests
			// (exempt /internal/* which validates its own per-turn MCP token + loopback peer).
			if strings.HasPrefix(r.URL.Path, "/api/") {
				if !isAllowedDesktopHost(r.Host) {
					writeErr(w, http.StatusForbidden, errors.New("non-loopback host rejected"))
					return
				}
				gotHdr := r.Header.Get("X-Tymp-Desktop-Token")
				gotQry := r.URL.Query().Get("dtok")
				okHdr := len(gotHdr) == len(s.desktopToken) && subtle.ConstantTimeCompare([]byte(gotHdr), []byte(s.desktopToken)) == 1
				okQry := len(gotQry) == len(s.desktopToken) && subtle.ConstantTimeCompare([]byte(gotQry), []byte(s.desktopToken)) == 1
				if !okHdr && !okQry {
					writeErr(w, http.StatusForbidden, errors.New("missing or invalid desktop loopback token"))
					return
				}
			}
		} else if orig := r.Header.Get("Origin"); orig != "" && len(s.svc.Auth.AllowedOrigins()) > 0 {
			if s.svc.Auth.CheckOrigin(r) {
				w.Header().Set("Access-Control-Allow-Origin", orig)
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, If-Match, If-None-Match, X-Filename, X-Parts, X-Target-Path, Range")
				w.Header().Set("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag, X-Tymp-SVS-Cache, X-Tymp-SVS-Singer")
				w.Header().Set("Access-Control-Allow-Credentials", "true")
				w.Header().Set("Vary", "Origin")
			}
			if r.Method == http.MethodOptions {
				if s.svc.Auth.CheckOrigin(r) {
					w.WriteHeader(http.StatusNoContent)
				} else {
					w.WriteHeader(http.StatusForbidden)
				}
				return
			}
		}
		s.mux.ServeHTTP(w, r)
	})
}

func (s *HTTPServer) broadcastWS(ev app.Event) {
	s.wsMu.Lock()
	list := make([]*wsConn, 0, len(s.wsClients))
	for c := range s.wsClients {
		list = append(list, c)
	}
	s.wsMu.Unlock()
	for _, c := range list {
		// Strict per-account event isolation: users only receive their own workspace/AI events.
		if c.owner != ev.Owner {
			continue
		}
		// Disconnect/skip WebSocket clients whose session was logged out or expired.
		if !s.svc.Auth.IsSessionActive(c.sessID) {
			s.wsMu.Lock()
			delete(s.wsClients, c)
			s.wsMu.Unlock()
			_ = c.c.Close()
			continue
		}
		if ev.Topic == "ai" && !s.svc.Auth.SessionHasAI(c.sessID) {
			continue
		}
		if err := c.sendJSON(ev); err != nil {
			s.wsMu.Lock()
			delete(s.wsClients, c)
			s.wsMu.Unlock()
			_ = c.c.Close()
		}
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": err.Error()})
}

func (s *HTTPServer) requireAuth(fn func(http.ResponseWriter, *http.Request, *auth.Session)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess, ok := s.svc.Auth.AuthenticateRequest(r)
		if !ok {
			writeErr(w, http.StatusUnauthorized, auth.ErrUnauthorized)
			return
		}
		fn(w, r, sess)
	}
}

func (s *HTTPServer) requireAIAuth(fn func(http.ResponseWriter, *http.Request, *auth.Session)) http.HandlerFunc {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if !s.svc.Auth.SessionHasAI(sess.ID) && !sess.AIEnabled {
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error": auth.ErrAIInviteRequired.Error(),
				"code":  "ai_invite_required",
			})
			return
		}
		fn(w, r, sess)
	})
}

func (s *HTTPServer) scopedService(w http.ResponseWriter, sess *auth.Session) (*app.Service, bool) {
	usvc, err := s.svc.ForSession(sess)
	if err != nil {
		writeErr(w, http.StatusForbidden, err)
		return nil, false
	}
	return usvc, true
}

func sessionOwner(sess *auth.Session) string {
	if sess != nil && sess.Role == auth.RoleUser {
		return sess.Username
	}
	return ""
}

func (s *HTTPServer) routes() {
	// Lightweight health check + latency & capability probe for mobile multi-server pairing
	s.registerReleaseRoutes()
	s.mux.HandleFunc("/api/v1/ping", func(w http.ResponseWriter, r *http.Request) {
		sess, authed := s.svc.Auth.AuthenticateRequest(r)
		resp := map[string]any{
			"ok":                  true,
			"apiVersion":          APIVersion,
			"minClientApiVersion": 1,
			"headless":            s.staticFS == nil,
			"serverTime":          time.Now().UTC().Format(time.RFC3339Nano),
			"authEnabled":         s.svc.Auth.Enabled(),
			"authenticated":       authed,
			"accountsEnabled":     s.svc.Auth.AccountsEnabled(),
			"allowRegister":       s.svc.Auth.AllowRegister(),
		}
		if authed || !s.svc.Auth.Enabled() {
			info := s.svc.GetSystemInfo()
			resp["version"] = info.Version
			resp["mode"] = info.Mode
			if sess != nil {
				resp["username"] = sess.Username
				resp["role"] = sess.Role
				resp["aiAccess"] = sess.AIEnabled || s.svc.Auth.SessionHasAI(sess.ID)
			}
			resp["capabilities"] = map[string]bool{
				"core": s.svc.Engine.HasCore(),
				"ms4":  info.Capabilities.HasMuseScore4,
				"sf":   info.SoundFont.Found,
				"agy":  info.AI.HasAgy,
				"sv2":  info.Sv2BridgeDir != "",
				"svpC": info.Capabilities.HasSvpC,
				"svs":  s.svc.SVS != nil && s.svc.SVS.HasWorker(),
			}
		}
		writeJSON(w, 200, resp)
	})

	// Public auth endpoints
	s.mux.HandleFunc("/api/v1/auth/status", func(w http.ResponseWriter, r *http.Request) {
		sess, ok := s.svc.Auth.AuthenticateRequest(r)
		elev := false
		elevUntil := ""
		username := ""
		role := ""
		aiAccess := !s.svc.Auth.Enabled()
		allowFull := s.svc.Opts.AllowAIFullAccess
		rememberMe := false
		expiresAt := ""
		if ok && sess != nil {
			username = sess.Username
			role = sess.Role
			aiAccess = sess.AIEnabled || s.svc.Auth.SessionHasAI(sess.ID)
			rememberMe = sess.RememberMe
			if !sess.ExpiresAt.IsZero() && sess.ID != "local" && sess.ID != "bearer" {
				expiresAt = sess.ExpiresAt.UTC().Format(time.RFC3339)
			}
			// Keep browser cookie expiry synced when a remembered session slides forward
			if sess.RememberMe && r.Header.Get("Authorization") == "" {
				if c, cerr := r.Cookie(auth.CookieName); cerr == nil && c.Value == sess.ID {
					s.svc.Auth.SetSessionCookie(w, sess)
				}
			}
			if sess.Role == auth.RoleUser {
				allowFull = false
			}
			var t time.Time
			elev, t = s.svc.Auth.IsElevated(sess.ID)
			if elev {
				elevUntil = t.Format(time.RFC3339)
			}
		}
		writeJSON(w, 200, map[string]any{
			"authEnabled":        s.svc.Auth.Enabled(),
			"authenticated":      ok,
			"accountsEnabled":    s.svc.Auth.AccountsEnabled(),
			"allowRegister":      s.svc.Auth.AllowRegister(),
			"username":           username,
			"role":               role,
			"aiAccess":           aiAccess,
			"aiInviteConfigured": s.svc.Auth.InviteConfigured(),
			"rememberMe":         rememberMe,
			"expiresAt":          expiresAt,
			"allowAiFullAccess":  allowFull,
			"elevated":           elev,
			"elevatedUntil":      elevUntil,
		})
	})

	s.mux.HandleFunc("/api/v1/auth/register", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			Username   string `json:"username"`
			Password   string `json:"password"`
			InviteCode string `json:"inviteCode"`
			Mode       string `json:"mode"`       // optional: "token" returns session Bearer token for mobile clients
			RememberMe *bool  `json:"rememberMe"` // optional: true => 30-day persisted sliding session
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		tokenMode := strings.EqualFold(strings.TrimSpace(body.Mode), "token")
		ttl, _, remember := auth.ResolveSessionTTL(tokenMode, body.RememberMe)
		sess, err := s.svc.Auth.RegisterWithOptions(auth.ClientIP(r), body.Username, body.Password, body.InviteCode, ttl, remember)
		if err != nil {
			code := http.StatusBadRequest
			errCode := "register_failed"
			switch {
			case errors.Is(err, auth.ErrRateLimited):
				code = http.StatusTooManyRequests
				errCode = "rate_limited"
			case errors.Is(err, auth.ErrAccountsDisabled), errors.Is(err, auth.ErrRegisterDisabled):
				code = http.StatusForbidden
				errCode = "register_disabled"
			case errors.Is(err, auth.ErrUserExists):
				code = http.StatusConflict
				errCode = "user_exists"
			case errors.Is(err, auth.ErrInvalidInviteCode):
				code = http.StatusForbidden
				errCode = "invalid_invite_code"
			case errors.Is(err, auth.ErrInviteNotConfigured):
				code = http.StatusBadRequest
				errCode = "invite_not_configured"
			case errors.Is(err, auth.ErrInvalidUsername), errors.Is(err, auth.ErrReservedUsername):
				errCode = "invalid_username"
			case errors.Is(err, auth.ErrInvalidPassword):
				errCode = "invalid_password"
			}
			writeJSON(w, code, map[string]string{"error": err.Error(), "code": errCode})
			return
		}
		// Ensure isolated per-user workspace directory exists immediately on registration.
		_, _ = s.svc.ForSession(sess)
		resp := map[string]any{
			"ok":         true,
			"expiresAt":  sess.ExpiresAt.UTC().Format(time.RFC3339),
			"rememberMe": sess.RememberMe,
			"username":   sess.Username,
			"role":       sess.Role,
			"aiAccess":   sess.AIEnabled,
		}
		if tokenMode {
			resp["token"] = sess.ID
		} else {
			s.svc.Auth.SetSessionCookie(w, sess)
		}
		writeJSON(w, 200, resp)
	})

	s.mux.HandleFunc("/api/v1/auth/login", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			Username   string `json:"username"`
			Password   string `json:"password"`
			Secret     string `json:"secret"`
			Mode       string `json:"mode"`       // optional: "token" returns session Bearer token for cross-origin mobile clients
			RememberMe *bool  `json:"rememberMe"` // optional: true => 30-day persisted sliding session
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		tokenMode := strings.EqualFold(strings.TrimSpace(body.Mode), "token")
		ttl, _, remember := auth.ResolveSessionTTL(tokenMode, body.RememberMe)
		var (
			sess *auth.Session
			err  error
		)
		if strings.TrimSpace(body.Username) != "" {
			sess, err = s.svc.Auth.LoginAccountWithOptions(auth.ClientIP(r), body.Username, body.Password, ttl, remember)
		} else {
			sess, err = s.svc.Auth.LoginWithOptions(auth.ClientIP(r), body.Secret, ttl, remember)
		}
		if err != nil {
			code := http.StatusUnauthorized
			if errors.Is(err, auth.ErrRateLimited) {
				code = http.StatusTooManyRequests
			} else if errors.Is(err, auth.ErrAccountsDisabled) {
				code = http.StatusForbidden
			}
			writeErr(w, code, err)
			return
		}
		resp := map[string]any{
			"ok":         true,
			"expiresAt":  sess.ExpiresAt.UTC().Format(time.RFC3339),
			"rememberMe": sess.RememberMe,
			"username":   sess.Username,
			"role":       sess.Role,
			"aiAccess":   sess.AIEnabled,
		}
		if tokenMode {
			resp["token"] = sess.ID
		} else {
			s.svc.Auth.SetSessionCookie(w, sess)
		}
		writeJSON(w, 200, resp)
	})

	s.mux.HandleFunc("/api/v1/auth/redeem-invite", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			InviteCode string `json:"inviteCode"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		if err := s.svc.Auth.RedeemInvite(auth.ClientIP(r), sess, body.InviteCode); err != nil {
			code := http.StatusForbidden
			errCode := "invalid_invite_code"
			if errors.Is(err, auth.ErrRateLimited) {
				code = http.StatusTooManyRequests
				errCode = "rate_limited"
			} else if errors.Is(err, auth.ErrInviteNotConfigured) {
				code = http.StatusBadRequest
				errCode = "invite_not_configured"
			} else if errors.Is(err, auth.ErrUnauthorized) {
				code = http.StatusUnauthorized
				errCode = "unauthorized"
			}
			writeJSON(w, code, map[string]string{"error": err.Error(), "code": errCode})
			return
		}
		writeJSON(w, 200, map[string]any{
			"ok":       true,
			"aiAccess": true,
			"username": sess.Username,
		})
	}))

	s.mux.HandleFunc("/api/v1/auth/ws-ticket", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		ticket, exp, err := s.svc.Auth.IssueWSTicket(sess.ID)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, map[string]any{
			"ticket":     ticket,
			"expiresAt":  exp.UTC().Format(time.RFC3339),
			"ttlSeconds": int(auth.WSTicketTTL.Seconds()),
		})
	}))

	s.mux.HandleFunc("/api/v1/auth/logout", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if c, err := r.Cookie(auth.CookieName); err == nil {
			s.svc.Auth.Logout(c.Value)
		}
		if ah := r.Header.Get("Authorization"); strings.HasPrefix(ah, "Bearer ") {
			s.svc.Auth.Logout(strings.TrimSpace(strings.TrimPrefix(ah, "Bearer ")))
		}
		s.svc.Auth.ClearSessionCookie(w)
		writeJSON(w, 200, map[string]bool{"ok": true})
	})

	// Internal loopback callback strictly for local --mcp child process
	s.mux.HandleFunc("/internal/ai/proposals", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !auth.IsLoopbackAddr(r.RemoteAddr) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		gotTok := strings.TrimSpace(r.Header.Get("X-Tymp-Internal-Token"))
		if gotTok == "" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var prop ai.PatchProposal
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&prop); err != nil {
			writeErr(w, 400, err)
			return
		}
		if !s.svc.ValidateInternalToken(prop.TurnID, gotTok) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		out, err := s.svc.RegisterProposal(&prop)
		if err != nil {
			writeErr(w, 422, err)
			return
		}
		writeJSON(w, 200, map[string]string{"id": out.ID, "status": out.Status})
	})

	// Internal loopback endpoint returning the live unsaved editor buffer for the active AI turn
	s.mux.HandleFunc("/internal/ai/draft", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !auth.IsLoopbackAddr(r.RemoteAddr) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		turnID := strings.TrimSpace(r.URL.Query().Get("turnId"))
		if turnID == "" {
			writeErr(w, 400, fmt.Errorf("turnId is required"))
			return
		}
		if !s.svc.ValidateInternalToken(turnID, r.Header.Get("X-Tymp-Internal-Token")) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		draft, ok := s.svc.FindTurnDraft(turnID)
		if !ok {
			writeErr(w, 404, ai.ErrTurnNotFound)
			return
		}
		writeJSON(w, 200, draft)
	})

	// System info & instruments
	s.mux.HandleFunc("/api/v1/system", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		if r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true") {
			s.svc.RecheckAgy()
		}
		writeJSON(w, 200, usvc.GetSystemInfo())
	}))

	s.mux.HandleFunc("/api/v1/instruments", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		raw, err := s.svc.ListInstruments()
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write(raw)
	}))

	// WebSocket event stream (supports Cookie/Bearer OR 30-second one-time ?ticket= from /api/v1/auth/ws-ticket)
	s.mux.HandleFunc("/api/v1/ws", func(w http.ResponseWriter, r *http.Request) {
		var (
			sess   *auth.Session
			authed bool
		)
		if ticket := strings.TrimSpace(r.URL.Query().Get("ticket")); ticket != "" {
			sess, authed = s.svc.Auth.ConsumeWSTicket(ticket)
		} else {
			sess, authed = s.svc.Auth.AuthenticateRequest(r)
		}
		if !authed {
			writeErr(w, http.StatusUnauthorized, auth.ErrUnauthorized)
			return
		}
		conn, err := s.upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		sessID := ""
		if sess != nil {
			sessID = sess.ID
		}
		wc := &wsConn{c: conn, sessID: sessID, owner: sessionOwner(sess)}
		s.wsMu.Lock()
		s.wsClients[wc] = struct{}{}
		s.wsMu.Unlock()
		defer func() {
			s.wsMu.Lock()
			delete(s.wsClients, wc)
			s.wsMu.Unlock()
			_ = conn.Close()
		}()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				break
			}
		}
	})

	// Incremental SHA-256 sync manifest for mobile HybridSyncBackend
	s.mux.HandleFunc("/api/v1/sync/manifest", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		root := usvc.Store.Root()
		type manifestEntry struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
			Size   int64  `json:"size"`
			MTime  string `json:"mtime"`
		}
		entries := make([]manifestEntry, 0, 32)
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
			low := strings.ToLower(name)
			if !strings.HasSuffix(low, ".tymp") && !strings.HasSuffix(low, ".tympproj.json") {
				return nil
			}
			info, ierr := d.Info()
			if ierr != nil || info.Size() > (64<<20) {
				return nil
			}
			f, ferr := os.Open(p)
			if ferr != nil {
				return nil
			}
			h := sha256.New()
			_, cerr := io.Copy(h, f)
			_ = f.Close()
			if cerr != nil {
				return nil
			}
			rel, rerr := filepath.Rel(root, p)
			if rerr != nil {
				return nil
			}
			entries = append(entries, manifestEntry{
				Path:   filepath.ToSlash(rel),
				SHA256: hex.EncodeToString(h.Sum(nil)),
				Size:   info.Size(),
				MTime:  info.ModTime().UTC().Format(time.RFC3339),
			})
			return nil
		})
		writeJSON(w, 200, map[string]any{
			"workspaceRoot": root,
			"generatedAt":   time.Now().UTC().Format(time.RFC3339),
			"entries":       entries,
		})
	}))

	// Workspace files
	s.mux.HandleFunc("/api/v1/files", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		dir := r.URL.Query().Get("dir")
		list, err := usvc.ListFiles(dir)
		if err != nil {
			code := 500
			if errors.Is(err, workspace.ErrPathEscape) {
				code = 403
			}
			writeErr(w, code, err)
			return
		}
		writeJSON(w, 200, map[string]any{"files": list})
	}))

	s.mux.HandleFunc("/api/v1/file", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		switch r.Method {
		case http.MethodGet:
			p := r.URL.Query().Get("path")
			q := r.URL.Query()
			rawMode := q.Get("raw") == "1" || strings.EqualFold(q.Get("raw"), "true") ||
				q.Get("noAst") == "1" || strings.EqualFold(q.Get("noAst"), "true")
			var (
				res *app.FileReadResult
				err error
			)
			if rawMode {
				res, err = usvc.OpenScoreRaw(p)
			} else {
				res, err = usvc.OpenScore(r.Context(), p)
			}
			if err != nil {
				code := 500
				if errors.Is(err, workspace.ErrPathEscape) {
					code = 403
				} else if errors.Is(err, workspace.ErrNotFound) {
					code = 404
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, res)
		case http.MethodPut, http.MethodPost:
			const maxSaveBody = 32 << 20
			rawBody, rerr := io.ReadAll(io.LimitReader(r.Body, maxSaveBody+1))
			if rerr != nil {
				writeErr(w, 400, rerr)
				return
			}
			if int64(len(rawBody)) > maxSaveBody {
				writeErr(w, http.StatusRequestEntityTooLarge, fmt.Errorf("保存请求体超过 32 MiB 上限"))
				return
			}
			var body struct {
				Path           string `json:"path"`
				Content        string `json:"content"`
				Reason         string `json:"reason"`
				ExpectedSHA256 string `json:"expectedSha256"`
				WorkspaceRoot  string `json:"workspaceRoot"`
				Force          bool   `json:"force"`
				CreateOnly     bool   `json:"createOnly"`
			}
			if err := json.Unmarshal(rawBody, &body); err != nil {
				writeErr(w, 400, err)
				return
			}
			createOnly := body.CreateOnly || strings.TrimSpace(r.Header.Get("If-None-Match")) == "*"
			if createOnly && !body.Force {
				sha, err := usvc.CreateScoreRawExclusive(body.Path, body.Content, body.WorkspaceRoot)
				if err != nil {
					if errors.Is(err, workspace.ErrAlreadyExists) {
						_, curSHA, _ := usvc.Store.ReadFile(body.Path)
						mtime := ""
						if resolved, rerr := usvc.Store.SafePath(body.Path); rerr == nil {
							if st, serr := os.Stat(resolved); serr == nil {
								mtime = st.ModTime().UTC().Format(time.RFC3339)
							}
						}
						writeJSON(w, http.StatusConflict, map[string]any{
							"error":         fmt.Sprintf("远端已存在同名文件 %q，已拒绝覆盖", body.Path),
							"code":          "file_exists",
							"currentSha256": curSHA,
							"mtime":         mtime,
						})
						return
					}
					if errors.Is(err, app.ErrWorkspaceMismatch) {
						writeJSON(w, http.StatusConflict, map[string]any{
							"error": err.Error(),
							"code":  "workspace_mismatch",
						})
						return
					}
					code := 500
					if errors.Is(err, workspace.ErrPathEscape) {
						code = 403
					}
					writeErr(w, code, err)
					return
				}
				writeJSON(w, 200, map[string]any{"ok": true, "sha256": sha, "created": true})
				return
			}
			expSHA := body.ExpectedSHA256
			if expSHA == "" {
				if im := strings.TrimSpace(r.Header.Get("If-Match")); im != "" && im != "*" {
					im = strings.TrimPrefix(im, "W/")
					expSHA = strings.Trim(im, `"`)
				}
			}
			if body.Force {
				expSHA = ""
			}
			sha, err := usvc.SaveScoreChecked(body.Path, body.Content, expSHA, body.WorkspaceRoot, body.Reason)
			if err != nil {
				var ce *workspace.ConflictError
				if errors.As(err, &ce) {
					mtime := ""
					if app.IsExternalHandle(body.Path) && usvc.ExtFiles != nil {
						if resolved, rerr := usvc.ExtFiles.Resolve(body.Path); rerr == nil {
							if st, serr := os.Stat(resolved); serr == nil {
								mtime = st.ModTime().UTC().Format(time.RFC3339)
							}
						}
					} else if resolved, rerr := usvc.Store.SafePath(body.Path); rerr == nil {
						if st, serr := os.Stat(resolved); serr == nil {
							mtime = st.ModTime().UTC().Format(time.RFC3339)
						}
					}
					writeJSON(w, http.StatusConflict, map[string]any{
						"error":          ce.Error(),
						"code":           "conflict",
						"expectedSha256": ce.ExpectedSHA,
						"currentSha256":  ce.CurrentSHA,
						"mtime":          mtime,
					})
					return
				}
				if errors.Is(err, app.ErrWorkspaceMismatch) {
					writeJSON(w, http.StatusConflict, map[string]any{
						"error": err.Error(),
						"code":  "workspace_mismatch",
					})
					return
				}
				code := 500
				if errors.Is(err, workspace.ErrPathEscape) {
					code = 403
				}
				writeErr(w, code, err)
				return
			}
			if s.svc.Cloud != nil && s.svc.Opts.IsDesktop && !app.IsExternalHandle(body.Path) {
				s.svc.Cloud.AutoPushFileIfTracked(usvc.Store, body.Path)
			}
			writeJSON(w, 200, map[string]any{"ok": true, "sha256": sha})
		case http.MethodDelete:
			p := r.URL.Query().Get("path")
			wsRoot := r.URL.Query().Get("workspaceRoot")
			expSHA := strings.TrimSpace(r.URL.Query().Get("expectedSha256"))
			if expSHA == "" {
				if im := strings.TrimSpace(r.Header.Get("If-Match")); im != "" && im != "*" {
					im = strings.TrimPrefix(im, "W/")
					expSHA = strings.Trim(im, `"`)
				}
			}
			if err := usvc.DeleteScoreChecked(p, expSHA, wsRoot); err != nil {
				var ce *workspace.ConflictError
				if errors.As(err, &ce) {
					mtime := ""
					if resolved, rerr := usvc.Store.SafePath(p); rerr == nil {
						if st, serr := os.Stat(resolved); serr == nil {
							mtime = st.ModTime().UTC().Format(time.RFC3339)
						}
					}
					writeJSON(w, http.StatusConflict, map[string]any{
						"error":          ce.Error(),
						"code":           "conflict",
						"expectedSha256": ce.ExpectedSHA,
						"currentSha256":  ce.CurrentSHA,
						"mtime":          mtime,
					})
					return
				}
				if errors.Is(err, workspace.ErrNotFound) && expSHA != "" {
					writeJSON(w, 200, map[string]any{"ok": true, "alreadyDeleted": true})
					return
				}
				if errors.Is(err, app.ErrWorkspaceMismatch) {
					writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "code": "workspace_mismatch"})
					return
				}
				code := 400
				if errors.Is(err, workspace.ErrPathEscape) {
					code = 403
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, map[string]bool{"ok": true})
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))

	s.mux.HandleFunc("/api/v1/file/new", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		var body struct {
			Path string              `json:"path"`
			Spec engine.NewScoreSpec `json:"spec"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		res, err := usvc.CreateScore(r.Context(), body.Path, body.Spec)
		if err != nil {
			code := 400
			if errors.Is(err, workspace.ErrAlreadyExists) {
				code = http.StatusConflict
			} else if errors.Is(err, workspace.ErrPathEscape) {
				code = http.StatusForbidden
			}
			writeErr(w, code, err)
			return
		}
		writeJSON(w, 200, res)
	}))

	// Desktop-only external `.tymp` recent list (strictly allowlisted handles; never accepts arbitrary paths over HTTP)
	s.mux.HandleFunc("/api/v1/external/recent", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !s.svc.Opts.IsDesktop || s.svc.ExtFiles == nil {
			writeErr(w, http.StatusForbidden, workspace.ErrPathEscape)
			return
		}
		list, err := s.svc.ListRecentExternalFiles()
		if err != nil {
			writeErr(w, http.StatusForbidden, err)
			return
		}
		writeJSON(w, 200, map[string]any{"files": list})
	}))

	// Open-source DiffSinger ONNX Singing Voice Synthesis (SVS) endpoints
	s.mux.HandleFunc("/api/v1/svs/status", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.SVS == nil {
			writeJSON(w, 200, svs.Status{Available: false, Voicebanks: svs.PresetVoicebanks()})
			return
		}
		isPriv := s.svc.Opts.IsDesktop || sess == nil || sess.Role != auth.RoleUser
		refresh := isPriv && r.URL.Query().Get("refresh") == "1"
		st := s.svc.SVS.Status(r.Context(), refresh)
		if s.svc.Opts.IsDesktop {
			st.DeploymentScope = "desktop-local"
		}
		if !isPriv {
			// Redact host filesystem paths from unprivileged multi-user accounts
			st.WorkerScript = ""
			st.PythonPath = ""
			st.VoicebanksDir = ""
			for i := range st.Voicebanks {
				st.Voicebanks[i].InstallDir = ""
			}
		}
		writeJSON(w, 200, st)
	}))

	s.mux.HandleFunc("/api/v1/svs/voicebanks/install", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.SVS == nil {
			writeErr(w, http.StatusServiceUnavailable, fmt.Errorf("SVS 服务未启用"))
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可安装/导入服务端声库"))
			return
		}
		ct := strings.ToLower(r.Header.Get("Content-Type"))
		if strings.HasPrefix(ct, "multipart/form-data") {
			r.Body = http.MaxBytesReader(w, r.Body, svs.MaxZipExtractBytes+(4<<20))
			if err := r.ParseMultipartForm(64 << 20); err != nil {
				writeErr(w, 400, err)
				return
			}
			if r.MultipartForm != nil {
				defer r.MultipartForm.RemoveAll()
			}
			f, hdr, err := r.FormFile("file")
			if err != nil {
				writeErr(w, 400, fmt.Errorf("请上传 DiffSinger 声库 .zip 文件"))
				return
			}
			defer f.Close()
			tmpZip, err := os.CreateTemp("", "tymp-vb-*.zip")
			if err != nil {
				writeErr(w, 500, err)
				return
			}
			tmpPath := tmpZip.Name()
			defer os.Remove(tmpPath)
			if _, err := io.Copy(tmpZip, io.LimitReader(f, svs.MaxZipExtractBytes)); err != nil {
				_ = tmpZip.Close()
				writeErr(w, 500, err)
				return
			}
			_ = tmpZip.Close()
			vb, err := s.svc.SVS.ImportZipFile(hdr.Filename, tmpPath)
			if err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "voicebank": vb})
			return
		}
		var body struct {
			PresetID string `json:"presetId"`
			URL      string `json:"url"`
			Name     string `json:"name"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		if u := strings.TrimSpace(body.URL); u != "" {
			vbID, err := s.svc.SVS.StartInstallFromURL(u, strings.TrimSpace(body.Name))
			if err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 202, map[string]any{"ok": true, "started": true, "voicebankId": vbID})
			return
		}
		if err := s.svc.SVS.StartInstallPreset(strings.TrimSpace(body.PresetID)); err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 202, map[string]any{"ok": true, "started": true, "presetId": body.PresetID})
	}))

	s.mux.HandleFunc("/api/v1/svs/voicebanks/cancel", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可取消服务端下载"))
			return
		}
		cancelled := s.svc.SVS != nil && s.svc.SVS.CancelInstall()
		writeJSON(w, 200, map[string]any{"ok": true, "cancelled": cancelled})
	}))

	s.mux.HandleFunc("/api/v1/svs/unload", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可卸载服务端 SVS 进程"))
			return
		}
		if s.svc.SVS != nil {
			s.svc.SVS.UnloadWorker()
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	}))

	s.mux.HandleFunc("/api/v1/svs/voicebanks", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodDelete {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.SVS == nil {
			writeErr(w, http.StatusServiceUnavailable, fmt.Errorf("SVS 服务未启用"))
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可删除服务端声库"))
			return
		}
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if err := s.svc.SVS.DeleteVoicebank(id); err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	}))

	s.mux.HandleFunc("/api/v1/svs/cache/clear", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可清空服务端 SVS 缓存"))
			return
		}
		if s.svc.SVS != nil {
			_ = s.svc.SVS.ClearCache()
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	}))

	s.mux.HandleFunc("/api/v1/svs/render-phrase", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.SVS == nil {
			writeErr(w, http.StatusServiceUnavailable, fmt.Errorf("SVS 服务未启用"))
			return
		}
		var req svs.RenderRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 512<<10)).Decode(&req); err != nil {
			writeErr(w, 400, err)
			return
		}
		wav, hit, singer, err := s.svc.SVS.RenderPhrase(r.Context(), req)
		if err != nil {
			if errors.Is(err, svs.ErrInvalidRenderRequest) {
				writeErr(w, http.StatusBadRequest, err)
				return
			}
			writeErr(w, 500, err)
			return
		}
		w.Header().Set("Content-Type", "audio/wav")
		if hit {
			w.Header().Set("X-Tymp-SVS-Cache", "hit")
		} else {
			w.Header().Set("X-Tymp-SVS-Cache", "miss")
		}
		if singer != "" {
			w.Header().Set("X-Tymp-SVS-Singer", url.PathEscape(singer))
		}
		w.WriteHeader(200)
		_, _ = w.Write(wav)
	}))

	s.mux.HandleFunc("/api/v1/file/meta", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		if r.Method == http.MethodGet {
			m, err := usvc.LoadMeta(r.URL.Query().Get("path"))
			if err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 200, m)
			return
		}
		var body struct {
			Path          string                `json:"path"`
			Meta          workspace.ProjectMeta `json:"meta"`
			WorkspaceRoot string                `json:"workspaceRoot"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		if err := usvc.SaveMetaChecked(body.Path, &body.Meta, body.WorkspaceRoot); err != nil {
			code := 400
			if errors.Is(err, app.ErrWorkspaceMismatch) {
				code = http.StatusConflict
			}
			writeErr(w, code, err)
			return
		}
		if s.svc.Cloud != nil && s.svc.Opts.IsDesktop && !app.IsExternalHandle(body.Path) {
			s.svc.Cloud.AutoPushMetaIfTracked(usvc.Store, body.Path)
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))

	s.mux.HandleFunc("/api/v1/file/snapshots", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		snaps, err := usvc.ListSnapshots(r.URL.Query().Get("path"))
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, map[string]any{"snapshots": snaps})
	}))

	s.mux.HandleFunc("/api/v1/file/restore", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		var body struct {
			Path   string `json:"path"`
			SnapID string `json:"snapId"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		res, err := usvc.RestoreSnapshot(r.Context(), body.Path, body.SnapID)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, res)
	}))

	// Real-time C Core AST parsing & tympTools maintenance
	s.mux.HandleFunc("/api/v1/ast", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		var body struct {
			Content  string `json:"content"`
			NoLyrics bool   `json:"noLyrics"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		raw, err := s.svc.ParseAST(r.Context(), body.Content, body.NoLyrics)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write(raw)
	}))

	s.mux.HandleFunc("/api/v1/tool", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		var body struct {
			Content string   `json:"content"`
			Subcmd  string   `json:"subcmd"`
			Args    []string `json:"args"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		res, err := s.svc.RunTool(r.Context(), body.Content, body.Subcmd, body.Args)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, res)
	}))

	// Live Jianpu SVG & format import/export (including pure C99 .svp v196)
	s.mux.HandleFunc("/api/v1/jianpu", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		var body struct {
			Content string         `json:"content"`
			Options jianpu.Options `json:"options"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		res, err := s.svc.RenderJianpu(r.Context(), body.Content, body.Options)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, res)
	}))

	s.mux.HandleFunc("/api/v1/export", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		var body struct {
			SrcPath  string                  `json:"srcPath"`
			Content  string                  `json:"content"`
			Download bool                    `json:"download"`
			Request  converter.ExportRequest `json:"request"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
		defer cancel()
		if body.Download {
			data, ctype, _, err := s.svc.ExportTempBytes(ctx, body.Content, body.Request)
			if err != nil {
				writeErr(w, 500, err)
				return
			}
			fname := body.Request.OutName
			if fname == "" {
				base := strings.TrimSuffix(filepath.Base(body.SrcPath), filepath.Ext(body.SrcPath))
				if base == "" {
					base = "score"
				}
				fname = base + "." + strings.ToLower(body.Request.Format)
				if body.Request.Format == "expanded" {
					fname = base + ".expanded.tymp"
				} else if body.Request.Format == "jianpu-pdf" {
					fname = base + "_jianpu.pdf"
				} else if body.Request.Format == "jianpu-svg" {
					fname = base + "_jianpu.html"
				}
			}
			if ctype == "application/zip" && !strings.EqualFold(filepath.Ext(fname), ".zip") {
				fname = strings.TrimSuffix(fname, filepath.Ext(fname)) + ".zip"
			}
			w.Header().Set("Content-Type", ctype)
			cleanName := filepath.Base(fname)
			asciiFallback := strings.Map(func(r rune) rune {
				if r >= 0x20 && r < 0x7F && r != '"' && r != '\\' {
					return r
				}
				return '_'
			}, cleanName)
			w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, asciiFallback, url.PathEscape(cleanName)))
			_, _ = w.Write(data)
			return
		}
		outRel, logStr, err := usvc.ExportToWorkspace(ctx, body.SrcPath, body.Content, body.Request)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "outPath": outRel, "log": logStr})
	}))

	s.mux.HandleFunc("/api/v1/import", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		tmpDir, err := os.MkdirTemp("", "tymp-up-*")
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		defer os.RemoveAll(tmpDir)

		var rawName, parts, targetRel string
		var upPath string
		var copied int64

		const maxUploadBytes int64 = 64 << 20
		copyBounded := func(dstPath string, src io.Reader) (int64, int, error) {
			outF, err := os.Create(dstPath)
			if err != nil {
				return 0, 500, err
			}
			n, copyErr := io.Copy(outF, io.LimitReader(src, maxUploadBytes+1))
			closeErr := outF.Close()
			if copyErr != nil {
				_ = os.Remove(dstPath)
				var mbe *http.MaxBytesError
				if errors.As(copyErr, &mbe) {
					return n, http.StatusRequestEntityTooLarge, fmt.Errorf("上传文件超过 64 MiB 上限，已拒绝导入")
				}
				return n, 400, fmt.Errorf("读取上传内容失败: %w", copyErr)
			}
			if closeErr != nil {
				_ = os.Remove(dstPath)
				return n, 500, closeErr
			}
			if n > maxUploadBytes {
				_ = os.Remove(dstPath)
				return n, http.StatusRequestEntityTooLarge, fmt.Errorf("上传文件超过 64 MiB 上限，已拒绝导入（不会保存截断文件）")
			}
			return n, 200, nil
		}

		ct := strings.ToLower(r.Header.Get("Content-Type"))
		if strings.HasPrefix(ct, "multipart/form-data") {
			// Allow small multipart boundary/header overhead while enforcing exact 64 MiB file limit below
			r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes+(4<<20))
			if err := r.ParseMultipartForm(8 << 20); err != nil {
				var mbe *http.MaxBytesError
				if errors.As(err, &mbe) {
					writeErr(w, http.StatusRequestEntityTooLarge, fmt.Errorf("上传文件超过 64 MiB 上限，已拒绝导入"))
					return
				}
				writeErr(w, 400, fmt.Errorf("解析上传表单失败: %w", err))
				return
			}
			defer func() {
				if r.MultipartForm != nil {
					_ = r.MultipartForm.RemoveAll()
				}
			}()
			f, hdr, err := r.FormFile("file")
			if err != nil {
				writeErr(w, 400, fmt.Errorf("未找到上传文件字段: %w", err))
				return
			}
			defer f.Close()
			rawName = filepath.Base(hdr.Filename)
			parts = r.FormValue("parts")
			targetRel = r.FormValue("targetPath")
			upPath = filepath.Join(tmpDir, rawName)
			var status int
			copied, status, err = copyBounded(upPath, f)
			if err != nil {
				writeErr(w, status, err)
				return
			}
		} else {
			// Raw binary upload mode (avoids WebView2 FormData(File) body truncation!)
			if dec, err := url.QueryUnescape(r.Header.Get("X-Filename")); err == nil && dec != "" {
				rawName = filepath.Base(dec)
			} else if qn := r.URL.Query().Get("filename"); qn != "" {
				rawName = filepath.Base(qn)
			} else {
				rawName = "imported.tymp"
			}
			parts = r.Header.Get("X-Parts")
			if dec, err := url.QueryUnescape(r.Header.Get("X-Target-Path")); err == nil {
				targetRel = dec
			}
			upPath = filepath.Join(tmpDir, rawName)
			var status int
			copied, status, err = copyBounded(upPath, r.Body)
			if err != nil {
				writeErr(w, status, err)
				return
			}
		}

		if copied == 0 {
			writeErr(w, 400, fmt.Errorf("上传文件内容为空（0 字节），已拒绝保存以免覆盖乐谱"))
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
		defer cancel()
		imp, err := usvc.ImportLocalFile(ctx, upPath, targetRel, parts)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, imp)
	}))

	// SoundFont streaming (MS Basic.sf3 with Range/ETag)
	s.mux.HandleFunc("/api/v1/audio/soundfont", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		s.svc.Audio.ServeSoundFont(w, r)
	}))

	// SV2 live bridge endpoints (desktop/admin only + pre-write confirmation enforced!)
	s.mux.HandleFunc("/api/v1/sv2/instances", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, auth.ErrAdminRequired)
			return
		}
		list, hiddenStale, err := s.svc.Sv2Bridge.ListInstancesDetailed()
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		procRun, procCnt := false, 0
		if s.svc.Opts.IsDesktop {
			procRun, procCnt = sv2.DetectSV2Process()
		}
		writeJSON(w, 200, map[string]any{
			"instances":      list,
			"bridgeDir":      s.svc.Sv2Bridge.Dir(),
			"hiddenStale":    hiddenStale,
			"processRunning": procRun,
			"processCount":   procCnt,
		})
	}))

	s.mux.HandleFunc("/api/v1/sv2/bridge-dir", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if !s.svc.Opts.IsDesktop {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			Dir string `json:"dir"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		dir := strings.TrimSpace(body.Dir)
		if dir == "" {
			dir = sv2.ResolveDesktopBridgeDir("")
		}
		s.svc.Sv2Bridge.SetDir(dir)
		list, hiddenStale, _ := s.svc.Sv2Bridge.ListInstancesDetailed()
		procRun, procCnt := sv2.DetectSV2Process()
		writeJSON(w, 200, map[string]any{
			"bridgeDir":      s.svc.Sv2Bridge.Dir(),
			"instances":      list,
			"hiddenStale":    hiddenStale,
			"processRunning": procRun,
			"processCount":   procCnt,
		})
	}))

	s.mux.HandleFunc("/api/v1/sv2/prepare", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, auth.ErrAdminRequired)
			return
		}
		var body struct {
			Content      string            `json:"content"`
			Opts         sv2.ExportOptions `json:"opts"`
			InstanceID   string            `json:"instanceId"`
			FileGuardKey string            `json:"fileGuardKey"`
			TrackMap     []int             `json:"trackMap"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		plan, err := s.svc.Sv2Bridge.PreparePush(r.Context(), body.Content, body.Opts, body.InstanceID, body.FileGuardKey, body.TrackMap)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, plan)
	}))

	s.mux.HandleFunc("/api/v1/sv2/confirm", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, auth.ErrAdminRequired)
			return
		}
		var body struct {
			ConfirmToken string `json:"confirmToken"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		res, err := s.svc.Sv2Bridge.ConfirmPush(r.Context(), body.ConfirmToken)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, res)
	}))

	// Antigravity AI endpoints (gated by AI invite code for registered user accounts; 4-tier permissions)
	s.mux.HandleFunc("/api/v1/ai/status", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		if r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true") {
			s.svc.RecheckAgy()
		}
		elev, until := s.svc.Auth.IsElevated(sess.ID)
		untilStr := ""
		if elev {
			untilStr = until.Format(time.RFC3339)
		}
		writeJSON(w, 200, map[string]any{
			"status":             usvc.AI.Status(),
			"aiAccess":           sess.AIEnabled || s.svc.Auth.SessionHasAI(sess.ID),
			"aiInviteConfigured": s.svc.Auth.InviteConfigured(),
			"elevated":           elev,
			"elevatedUntil":      untilStr,
		})
	}))

	s.mux.HandleFunc("/api/v1/ai/models", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		refresh := r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true")
		models, defModel, lastModel, err := usvc.AI.ListModels(r.Context(), refresh)
		resp := map[string]any{
			"models":        models,
			"defaultModel":  defModel,
			"lastUsedModel": lastModel,
		}
		if models == nil {
			resp["models"] = []ai.ModelInfo{}
		}
		if err != nil {
			resp["error"] = err.Error()
		}
		writeJSON(w, 200, resp)
	}))

	s.mux.HandleFunc("/api/v1/ai/elevate", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, auth.ErrAdminRequired)
			return
		}
		var body struct {
			Secret     string `json:"secret"`
			TTLMinutes int    `json:"ttlMinutes"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		until, err := s.svc.ElevateSessionFromIP(auth.ClientIP(r), sess.ID, body.Secret, body.TTLMinutes)
		if err != nil {
			if errors.Is(err, auth.ErrRateLimited) {
				writeErr(w, http.StatusTooManyRequests, err)
				return
			}
			// Return 403 (with distinct code) instead of 401 so clients do not treat wrong
			// elevation passwords as expired session tokens.
			if errors.Is(err, auth.ErrUnauthorized) {
				writeJSON(w, http.StatusForbidden, map[string]any{
					"error": "提权密码校验失败",
					"code":  "invalid_elevation_secret",
				})
				return
			}
			writeErr(w, http.StatusForbidden, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "elevatedUntil": until})
	}))

	s.mux.HandleFunc("/api/v1/ai/chat", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		var req ai.ChatRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&req); err != nil {
			writeErr(w, 400, err)
			return
		}
		req.SessionID = auditSessionLabel(sess)
		elev, _ := s.svc.Auth.IsElevated(sess.ID)
		req.HasValidElevationToken = (elev && sess.Role != auth.RoleUser) || s.svc.Opts.IsDesktop
		turnID, err := usvc.AI.StartChat(req)
		if err != nil {
			code := 400
			if errors.Is(err, ai.ErrFullAccessDisabled) || errors.Is(err, ai.ErrElevationRequired) || errors.Is(err, ai.ErrArtifactAccessDenied) {
				code = 403
			}
			writeErr(w, code, err)
			return
		}
		writeJSON(w, 200, map[string]string{"turnId": turnID})
	}))

	s.mux.HandleFunc("/api/v1/ai/kill", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		var body struct {
			TurnID string `json:"turnId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		okKill := usvc.AI.KillTurn(body.TurnID, auditSessionLabel(sess))
		writeJSON(w, 200, map[string]bool{"killed": okKill})
	}))

	s.mux.HandleFunc("/api/v1/ai/proposals/", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		tail := strings.TrimPrefix(r.URL.Path, "/api/v1/ai/proposals/")
		parts := strings.Split(tail, "/")
		if len(parts) != 2 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		id, action := parts[0], parts[1]
		switch action {
		case "accept":
			p, err := usvc.AI.AcceptProposal(id, auditSessionLabel(sess))
			if err != nil {
				code := 500
				if errors.Is(err, ai.ErrTurnNotFound) {
					code = http.StatusNotFound
				} else if errors.Is(err, ai.ErrProposalConflict) || errors.Is(err, ai.ErrWorkspaceMismatch) || errors.Is(err, ai.ErrProposalNotPending) {
					code = http.StatusConflict
				}
				writeErr(w, code, err)
				return
			}
			usvc.Broadcast(app.Event{Topic: "file_changed", Owner: sessionOwner(sess), Data: map[string]string{
				"path":          p.FilePath,
				"source":        "ai-accept",
				"sha256":        p.AfterSHA256,
				"workspaceRoot": p.WorkspaceRoot,
			}})
			writeJSON(w, 200, p)
		case "reject":
			p, err := usvc.AI.RejectProposal(id, auditSessionLabel(sess))
			if err != nil {
				code := http.StatusNotFound
				if errors.Is(err, ai.ErrProposalNotPending) {
					code = http.StatusConflict
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, p)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))

	s.mux.HandleFunc("/api/v1/ai/turns/", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		tail := strings.TrimPrefix(r.URL.Path, "/api/v1/ai/turns/")
		parts := strings.Split(tail, "/")
		if len(parts) == 2 && parts[1] == "rollback" {
			tr, err := usvc.AI.RollbackTurn(parts[0], auditSessionLabel(sess))
			if err != nil {
				code := 404
				if errors.Is(err, ai.ErrWorkspaceMismatch) {
					code = http.StatusConflict
				}
				writeErr(w, code, err)
				return
			}
			usvc.Broadcast(app.Event{Topic: "file_changed", Owner: sessionOwner(sess), Data: map[string]string{
				"path":          tr.FilePath,
				"source":        "ai-rollback",
				"sha256":        tr.AfterSHA256,
				"workspaceRoot": tr.WorkspaceRoot,
			}})
			writeJSON(w, 200, tr)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))

	s.mux.HandleFunc("/api/v1/ai/artifacts/", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		tail := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/v1/ai/artifacts/"), "/")
		if tail == "" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		parts := strings.Split(tail, "/")
		if len(parts) == 1 {
			if r.Method != http.MethodGet {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			art, err := usvc.AI.GetArtifact(parts[0])
			if err != nil {
				code := http.StatusInternalServerError
				switch {
				case errors.Is(err, ai.ErrArtifactNotFound):
					code = http.StatusNotFound
				case errors.Is(err, ai.ErrArtifactAccessDenied):
					code = http.StatusForbidden
				case errors.Is(err, ai.ErrArtifactTooLarge):
					code = http.StatusRequestEntityTooLarge
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, art)
			return
		}
		if len(parts) == 2 && parts[1] == "open-external" {
			if !s.svc.Opts.IsDesktop {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			if err := usvc.AI.OpenArtifactExternal(parts[0]); err != nil {
				code := http.StatusInternalServerError
				switch {
				case errors.Is(err, ai.ErrArtifactNotFound):
					code = http.StatusNotFound
				case errors.Is(err, ai.ErrArtifactAccessDenied):
					code = http.StatusForbidden
				case errors.Is(err, ai.ErrArtifactTooLarge):
					code = http.StatusRequestEntityTooLarge
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, map[string]bool{"ok": true})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))

	// Desktop-only window close-guard endpoints (strictly unavailable / 404 on remote servers)
	if s.svc.Opts.IsDesktop {
		s.mux.HandleFunc("/api/v1/desktop/dirty", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost && r.Method != http.MethodPut {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				Dirty    bool   `json:"dirty"`
				FilePath string `json:"filePath"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			if s.onDesktopDirty != nil {
				s.onDesktopDirty(body.Dirty, body.FilePath)
			}
			writeJSON(w, 200, map[string]bool{"ok": true})
		})

		s.mux.HandleFunc("/api/v1/desktop/confirm-close", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			writeJSON(w, 200, map[string]bool{"ok": true})
			if s.onDesktopClose != nil {
				s.onDesktopClose()
			}
		})
	}

	// Desktop-only optional cloud sync endpoints (strictly unavailable / 404 on remote servers)
	if s.svc.Opts.IsDesktop && s.svc.Cloud != nil {
		s.mux.HandleFunc("/api/v1/cloud/status", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			writeJSON(w, 200, s.svc.Cloud.Status(s.svc.Store.Root()))
		})

		s.mux.HandleFunc("/api/v1/cloud/verify", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost && r.Method != http.MethodGet {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			writeJSON(w, 200, s.svc.Cloud.VerifySession(r.Context(), s.svc.Store.Root()))
		})

		s.mux.HandleFunc("/api/v1/cloud/saved-credentials", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodDelete && r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			st, err := s.svc.Cloud.ClearSavedPassword(s.svc.Store.Root())
			if err != nil {
				writeErr(w, 500, err)
				return
			}
			writeJSON(w, 200, st)
		})

		s.mux.HandleFunc("/api/v1/cloud/config", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPut && r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var patch syncclient.ConfigPatch
			if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&patch); err != nil {
				writeErr(w, 400, err)
				return
			}
			st, err := s.svc.Cloud.UpdateConfig(s.svc.Store.Root(), patch)
			if err != nil {
				writeJSON(w, 400, map[string]any{"error": err.Error(), "status": st})
				return
			}
			writeJSON(w, 200, st)
		})

		s.mux.HandleFunc("/api/v1/cloud/ping", func(w http.ResponseWriter, r *http.Request) {
			rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
			if r.Method == http.MethodPost && rawURL == "" {
				var body struct {
					URL string `json:"url"`
				}
				_ = json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&body)
				rawURL = body.URL
			}
			writeJSON(w, 200, s.svc.Cloud.Ping(r.Context(), rawURL))
		})

		s.mux.HandleFunc("/api/v1/cloud/login", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				ServerURL        string `json:"serverUrl"`
				Username         string `json:"username"`
				Password         string `json:"password"`
				Secret           string `json:"secret"`
				StaticToken      bool   `json:"staticToken"`
				RememberMe       *bool  `json:"rememberMe"`
				RememberPassword *bool  `json:"rememberPassword"`
				UseSavedPassword bool   `json:"useSavedPassword"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 32<<10)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			authOpts := syncclient.AuthOptions{
				RememberMe:       body.RememberMe,
				RememberPassword: body.RememberPassword,
				UseSavedPassword: body.UseSavedPassword,
			}
			var (
				st  syncclient.Status
				err error
			)
			if strings.TrimSpace(body.Username) != "" || body.UseSavedPassword {
				st, err = s.svc.Cloud.LoginAccount(r.Context(), s.svc.Store.Root(), body.ServerURL, body.Username, body.Password, authOpts)
			} else {
				st, err = s.svc.Cloud.LoginSecret(r.Context(), s.svc.Store.Root(), body.ServerURL, body.Secret, body.StaticToken, authOpts)
			}
			if err != nil {
				writeErr(w, http.StatusUnauthorized, err)
				return
			}
			writeJSON(w, 200, st)
		})

		s.mux.HandleFunc("/api/v1/cloud/register", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				ServerURL        string `json:"serverUrl"`
				Username         string `json:"username"`
				Password         string `json:"password"`
				InviteCode       string `json:"inviteCode"`
				RememberMe       *bool  `json:"rememberMe"`
				RememberPassword *bool  `json:"rememberPassword"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 32<<10)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			authOpts := syncclient.AuthOptions{
				RememberMe:       body.RememberMe,
				RememberPassword: body.RememberPassword,
			}
			st, err := s.svc.Cloud.RegisterAccount(r.Context(), s.svc.Store.Root(), body.ServerURL, body.Username, body.Password, body.InviteCode, authOpts)
			if err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 200, st)
		})

		s.mux.HandleFunc("/api/v1/cloud/redeem-invite", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				InviteCode string `json:"inviteCode"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			st, err := s.svc.Cloud.RedeemInvite(r.Context(), s.svc.Store.Root(), body.InviteCode)
			if err != nil {
				if errors.Is(err, syncclient.ErrSessionExpired) {
					writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error(), "code": "session_expired", "status": st})
					return
				}
				writeErr(w, http.StatusForbidden, err)
				return
			}
			writeJSON(w, 200, st)
		})

		s.mux.HandleFunc("/api/v1/cloud/logout", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			st, err := s.svc.Cloud.Logout(r.Context(), s.svc.Store.Root())
			if err != nil {
				writeErr(w, 500, err)
				return
			}
			writeJSON(w, 200, st)
		})

		s.mux.HandleFunc("/api/v1/cloud/remote-files", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			man, err := s.svc.Cloud.ListRemoteFiles(r.Context())
			if err != nil {
				if errors.Is(err, syncclient.ErrSessionExpired) {
					writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error(), "code": "session_expired", "status": s.svc.Cloud.Status(s.svc.Store.Root())})
					return
				}
				code := 502
				if errors.Is(err, syncclient.ErrNotConnected) {
					code = 401
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, man)
		})

		s.mux.HandleFunc("/api/v1/cloud/sync", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
			defer cancel()
			sum, err := s.svc.Cloud.SyncNow(ctx, s.svc.Store)
			if err != nil {
				if errors.Is(err, syncclient.ErrSessionExpired) {
					writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error(), "code": "session_expired", "status": s.svc.Cloud.Status(s.svc.Store.Root())})
					return
				}
				code := 502
				if errors.Is(err, syncclient.ErrNotConnected) {
					code = 401
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, map[string]any{
				"summary": sum,
				"status":  s.svc.Cloud.Status(s.svc.Store.Root()),
			})
		})

		s.mux.HandleFunc("/api/v1/cloud/sync-file", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				Path      string `json:"path"`
				Direction string `json:"direction"` // push | pull
				Force     bool   `json:"force"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
			defer cancel()
			res, err := s.svc.Cloud.SyncSingleFile(ctx, s.svc.Store, body.Path, body.Direction, body.Force)
			if err != nil {
				if errors.Is(err, syncclient.ErrSessionExpired) {
					writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error(), "code": "session_expired", "status": s.svc.Cloud.Status(s.svc.Store.Root())})
					return
				}
				if errors.Is(err, syncclient.ErrConflict) && res != nil {
					writeJSON(w, http.StatusConflict, map[string]any{
						"error":  res.Message,
						"code":   "conflict",
						"result": res,
						"status": s.svc.Cloud.Status(s.svc.Store.Root()),
					})
					return
				}
				code := 500
				if errors.Is(err, syncclient.ErrNotConnected) {
					code = 401
				} else if errors.Is(err, workspace.ErrPathEscape) {
					code = 403
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, map[string]any{
				"result": res,
				"status": s.svc.Cloud.Status(s.svc.Store.Root()),
			})
		})

		s.mux.HandleFunc("/api/v1/cloud/resolve", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				Path   string `json:"path"`
				Choice string `json:"choice"` // keep-local | use-remote | save-copy
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
			defer cancel()
			st, err := s.svc.Cloud.ResolveConflict(ctx, s.svc.Store, body.Path, body.Choice)
			if err != nil {
				if errors.Is(err, syncclient.ErrSessionExpired) {
					writeJSON(w, http.StatusUnauthorized, map[string]any{"error": err.Error(), "code": "session_expired", "status": st})
					return
				}
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 200, st)
		})

		// Desktop-only Cloud AI proxy endpoints (keep cloud Bearer tokens strictly inside Go!)
		writeCloudAIErr := func(w http.ResponseWriter, err error) {
			if errors.Is(err, syncclient.ErrSessionExpired) {
				writeJSON(w, http.StatusUnauthorized, map[string]any{
					"error":  err.Error(),
					"code":   "session_expired",
					"status": s.svc.Cloud.Status(s.svc.Store.Root()),
				})
				return
			}
			if errors.Is(err, syncclient.ErrNotConnected) {
				writeJSON(w, http.StatusUnauthorized, map[string]any{
					"error": err.Error(),
					"code":  "not_connected",
				})
				return
			}
			if stCode, errCode, ok := syncclient.APIErrorDetails(err); ok {
				payload := map[string]any{"error": err.Error()}
				if errCode != "" {
					payload["code"] = errCode
				}
				writeJSON(w, stCode, payload)
				return
			}
			writeErr(w, http.StatusBadGateway, err)
		}

		s.mux.HandleFunc("/api/v1/cloud/ai/status", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			refresh := r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true")
			writeJSON(w, 200, s.svc.Cloud.AIStatus(r.Context(), refresh))
		})

		s.mux.HandleFunc("/api/v1/cloud/ai/models", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			refresh := r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true")
			res, err := s.svc.Cloud.AIModels(r.Context(), refresh)
			if err != nil {
				writeCloudAIErr(w, err)
				return
			}
			writeJSON(w, 200, res)
		})

		s.mux.HandleFunc("/api/v1/cloud/ai/stream", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				Active bool `json:"active"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			if !body.Active {
				s.svc.Cloud.StopAIStream()
				writeJSON(w, 200, map[string]any{"ok": true, "active": false})
				return
			}
			if err := s.svc.Cloud.EnsureAIStream(r.Context()); err != nil {
				writeCloudAIErr(w, err)
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "active": true})
		})

		s.mux.HandleFunc("/api/v1/cloud/ai/chat", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var req ai.ChatRequest
			if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&req); err != nil {
				writeErr(w, 400, err)
				return
			}
			turnID, err := s.svc.Cloud.AIChat(r.Context(), req)
			if err != nil {
				writeCloudAIErr(w, err)
				return
			}
			writeJSON(w, 200, map[string]string{"turnId": turnID})
		})

		s.mux.HandleFunc("/api/v1/cloud/ai/kill", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				TurnID string `json:"turnId"`
			}
			_ = json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&body)
			killed, err := s.svc.Cloud.AIKill(r.Context(), body.TurnID)
			if err != nil {
				writeCloudAIErr(w, err)
				return
			}
			writeJSON(w, 200, map[string]bool{"killed": killed})
		})

		s.mux.HandleFunc("/api/v1/cloud/ai/elevate", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var body struct {
				Secret     string `json:"secret"`
				TTLMinutes int    `json:"ttlMinutes"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			until, err := s.svc.Cloud.AIElevate(r.Context(), body.Secret, body.TTLMinutes)
			if err != nil {
				writeCloudAIErr(w, err)
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "elevatedUntil": until})
		})

		s.mux.HandleFunc("/api/v1/cloud/ai/proposals/", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			tail := strings.TrimPrefix(r.URL.Path, "/api/v1/cloud/ai/proposals/")
			parts := strings.Split(tail, "/")
			if len(parts) != 2 {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			id, action := parts[0], parts[1]
			switch action {
			case "accept":
				var body struct {
					ExpectedLocalSHA256 string `json:"expectedLocalSha256"`
					FilePath            string `json:"filePath"`
				}
				_ = json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body)
				st := s.svc.CurrentStore()
				// Pre-check local desktop file SHA before accepting remotely so local edits aren't silently clobbered.
				if body.ExpectedLocalSHA256 != "" && body.FilePath != "" && st != nil {
					if _, curSHA, rerr := st.ReadFile(body.FilePath); rerr == nil && curSHA != body.ExpectedLocalSHA256 {
						writeJSON(w, http.StatusConflict, map[string]any{
							"error":         "本地文件在审批前已发生改动，已拒绝覆盖（请先重载或处理冲突）",
							"code":          "local_conflict",
							"currentSha256": curSHA,
						})
						return
					}
				}
				p, err := s.svc.Cloud.AIAcceptProposal(r.Context(), id)
				if err != nil {
					writeCloudAIErr(w, err)
					return
				}
				// Apply accepted proposal atomically to the local desktop workspace (with snapshot) so local disk stays consistent!
				if p.FilePath != "" && !app.IsExternalHandle(p.FilePath) && p.ProposedText != "" && st != nil {
					localSHA, werr := st.AtomicWrite(p.FilePath, p.ProposedText, true, "cloud-ai-accept")
					if werr != nil {
						writeErr(w, 500, fmt.Errorf("云端已接受补丁，但写入本地工作区失败: %w", werr))
						return
					}
					s.svc.Cloud.RecordMirrorBaseline(st, p.FilePath, localSHA)
					p.AfterSHA256 = localSHA
					if len(p.PreviewAST) == 0 {
						pctx, pcancel := context.WithTimeout(r.Context(), 4*time.Second)
						if a, aerr := s.svc.Engine.ParseAST(pctx, p.ProposedText, false); aerr == nil {
							p.PreviewAST = a
						}
						pcancel()
					}
					s.svc.Broadcast(app.Event{Topic: "file_changed", Data: map[string]string{
						"path":          p.FilePath,
						"source":        "cloud-ai-accept",
						"sha256":        localSHA,
						"workspaceRoot": st.Root(),
					}})
				}
				writeJSON(w, 200, p)
			case "reject":
				p, err := s.svc.Cloud.AIRejectProposal(r.Context(), id)
				if err != nil {
					writeCloudAIErr(w, err)
					return
				}
				writeJSON(w, 200, p)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		})

		s.mux.HandleFunc("/api/v1/cloud/ai/turns/", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			tail := strings.TrimPrefix(r.URL.Path, "/api/v1/cloud/ai/turns/")
			parts := strings.Split(tail, "/")
			if len(parts) == 2 && parts[1] == "rollback" {
				tr, err := s.svc.Cloud.AIRollbackTurn(r.Context(), parts[0])
				if err != nil {
					writeCloudAIErr(w, err)
					return
				}
				if tr.FilePath != "" && tr.BeforeText != "" {
					if st := s.svc.CurrentStore(); st != nil {
						if localSHA, werr := st.AtomicWrite(tr.FilePath, tr.BeforeText, true, "cloud-ai-rollback"); werr == nil {
							tr.AfterSHA256 = localSHA
							s.svc.Cloud.RecordMirrorBaseline(st, tr.FilePath, localSHA)
							s.svc.Broadcast(app.Event{Topic: "file_changed", Data: map[string]string{
								"path":          tr.FilePath,
								"source":        "cloud-ai-rollback",
								"sha256":        localSHA,
								"workspaceRoot": st.Root(),
							}})
						}
					}
				}
				writeJSON(w, 200, tr)
				return
			}
			w.WriteHeader(http.StatusNotFound)
		})

		s.mux.HandleFunc("/api/v1/cloud/ai/artifacts/", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/v1/cloud/ai/artifacts/"), "/")
			if id == "" || strings.Contains(id, "/") {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			art, err := s.svc.Cloud.AIArtifact(r.Context(), id)
			if err != nil {
				writeCloudAIErr(w, err)
				return
			}
			writeJSON(w, 200, art)
		})
	}

	// Embedded SPA frontend
	if s.staticFS != nil {
		fserv := http.FileServer(http.FS(s.staticFS))
		s.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, "/api/") || strings.HasPrefix(r.URL.Path, "/internal/") {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			clean := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(r.URL.Path)), "/")
			if clean != "" {
				if f, err := s.staticFS.Open(clean); err == nil {
					f.Close()
					fserv.ServeHTTP(w, r)
					return
				}
			}
			r2 := r.Clone(r.Context())
			r2.URL.Path = "/"
			fserv.ServeHTTP(w, r2)
		})
	} else {
		// Headless API-only mode (tymp-server): provide a compact JSON service descriptor at GET /
		s.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"service":    "tymp-server",
				"apiVersion": APIVersion,
				"version":    app.Version,
				"headless":   true,
				"ping":       "/api/v1/ping",
			})
		})
	}
}

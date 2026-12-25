package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/auth"
)

func (s *HTTPServer) registerAuthRoutes() {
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
}

package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
)

func (s *HTTPServer) registerAIRoutes() {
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

	// Wave 4: BYOK Multi-LLM config & direct test endpoints (SSRF-hardened, origin-bound keys, never leaks raw API key)
	s.mux.HandleFunc("/api/v1/ai/byok/config", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if s.svc.Opts.DisableAI {
			writeErr(w, http.StatusForbidden, errors.New("AI features are disabled on this server"))
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		byok := usvc.AI.BYOK(s.svc.Opts.IsDesktop)
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, 200, byok.Public())
		case http.MethodPut, http.MethodPost:
			var body struct {
				ai.BYOKConfig
				ClearAPIKey bool `json:"clearApiKey"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			pub, err := byok.Update(body.BYOKConfig, body.ClearAPIKey)
			if err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 200, pub)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))

	s.mux.HandleFunc("/api/v1/ai/byok/test", s.requireAIAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.Opts.DisableAI {
			writeErr(w, http.StatusForbidden, errors.New("AI features are disabled on this server"))
			return
		}
		usvc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		var body ai.BYOKConfig
		_ = json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body)
		stored := usvc.AI.BYOK(s.svc.Opts.IsDesktop).Raw()
		cfg := stored
		if body.Provider != "" {
			cfg.Provider = body.Provider
		}
		if strings.TrimSpace(body.BaseURL) != "" {
			cfg.BaseURL = strings.TrimSpace(body.BaseURL)
		}
		if strings.TrimSpace(body.Model) != "" {
			cfg.Model = strings.TrimSpace(body.Model)
		}
		// Security: NEVER reuse stored plaintext APIKey against a different origin or provider!
		sameOrigin := ai.NormalizeOrigin(cfg.BaseURL) != "" && ai.NormalizeOrigin(cfg.BaseURL) == ai.NormalizeOrigin(stored.BaseURL)
		sameProvider := cfg.Provider == stored.Provider
		if strings.TrimSpace(body.APIKey) != "" {
			cfg.APIKey = strings.TrimSpace(body.APIKey)
		} else if !sameOrigin || !sameProvider {
			cfg.APIKey = ""
		}
		res, err := ai.CallBYOK(r.Context(), cfg, []ai.BYOKChatMessage{
			{Role: "user", Content: "Reply OK only."},
		}, 32, s.svc.Opts.IsDesktop)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "model": res.Model, "reply": res.Text})
	}))
}

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/app"
	"tymp-studio/internal/syncclient"
	"tymp-studio/internal/workspace"
)

func (s *HTTPServer) registerCloudRoutes() {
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
}

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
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
	"tymp-studio/internal/workspace"

	"github.com/gorilla/websocket"
)

type HTTPServer struct {
	svc        *app.Service
	staticFS   fs.FS
	mux        *http.ServeMux
	upgrader   websocket.Upgrader
	wsMu       sync.Mutex
	wsClients  map[*wsConn]struct{}
	unsubEvent func()
}

type wsConn struct {
	c  *websocket.Conn
	mu sync.Mutex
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

func (s *HTTPServer) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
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

func (s *HTTPServer) routes() {
	// Public auth endpoints
	s.mux.HandleFunc("/api/v1/auth/status", func(w http.ResponseWriter, r *http.Request) {
		sess, ok := s.svc.Auth.AuthenticateRequest(r)
		elev := false
		elevUntil := ""
		if ok && sess != nil {
			var t time.Time
			elev, t = s.svc.Auth.IsElevated(sess.ID)
			if elev {
				elevUntil = t.Format(time.RFC3339)
			}
		}
		writeJSON(w, 200, map[string]any{
			"authEnabled":       s.svc.Auth.Enabled(),
			"authenticated":     ok,
			"allowAiFullAccess": s.svc.Opts.AllowAIFullAccess,
			"elevated":          elev,
			"elevatedUntil":     elevUntil,
		})
	})

	s.mux.HandleFunc("/api/v1/auth/login", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			Secret string `json:"secret"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		sess, err := s.svc.Auth.Login(auth.ClientIP(r), body.Secret)
		if err != nil {
			code := http.StatusUnauthorized
			if errors.Is(err, auth.ErrRateLimited) {
				code = http.StatusTooManyRequests
			}
			writeErr(w, code, err)
			return
		}
		s.svc.Auth.SetSessionCookie(w, sess)
		writeJSON(w, 200, map[string]any{"ok": true, "expiresAt": sess.ExpiresAt.Format(time.RFC3339)})
	})

	s.mux.HandleFunc("/api/v1/auth/logout", func(w http.ResponseWriter, r *http.Request) {
		if c, err := r.Cookie(auth.CookieName); err == nil {
			s.svc.Auth.Logout(c.Value)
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
		if r.Header.Get("X-Tymp-Internal-Token") != s.svc.AI.InternalToken() {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var prop ai.PatchProposal
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&prop); err != nil {
			writeErr(w, 400, err)
			return
		}
		out, err := s.svc.AI.RegisterProposal(&prop)
		if err != nil {
			writeErr(w, 422, err)
			return
		}
		writeJSON(w, 200, map[string]string{"id": out.ID, "status": out.Status})
	})

	// System info & instruments
	s.mux.HandleFunc("/api/v1/system", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		writeJSON(w, 200, s.svc.GetSystemInfo())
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

	// WebSocket event stream
	s.mux.HandleFunc("/api/v1/ws", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		conn, err := s.upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		wc := &wsConn{c: conn}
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
	}))

	// Workspace files
	s.mux.HandleFunc("/api/v1/files", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		dir := r.URL.Query().Get("dir")
		list, err := s.svc.ListFiles(dir)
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

	s.mux.HandleFunc("/api/v1/file", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		switch r.Method {
		case http.MethodGet:
			p := r.URL.Query().Get("path")
			res, err := s.svc.OpenScore(r.Context(), p)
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
			var body struct {
				Path    string `json:"path"`
				Content string `json:"content"`
				Reason  string `json:"reason"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&body); err != nil {
				writeErr(w, 400, err)
				return
			}
			sha, err := s.svc.SaveScore(body.Path, body.Content, body.Reason)
			if err != nil {
				code := 500
				if errors.Is(err, workspace.ErrPathEscape) {
					code = 403
				}
				writeErr(w, code, err)
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "sha256": sha})
		case http.MethodDelete:
			p := r.URL.Query().Get("path")
			if err := s.svc.Store.DeleteFile(p); err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 200, map[string]bool{"ok": true})
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))

	s.mux.HandleFunc("/api/v1/file/new", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		var body struct {
			Path string              `json:"path"`
			Spec engine.NewScoreSpec `json:"spec"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		res, err := s.svc.CreateScore(r.Context(), body.Path, body.Spec)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, res)
	}))

	s.mux.HandleFunc("/api/v1/file/meta", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		if r.Method == http.MethodGet {
			m, err := s.svc.LoadMeta(r.URL.Query().Get("path"))
			if err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 200, m)
			return
		}
		var body struct {
			Path string                `json:"path"`
			Meta workspace.ProjectMeta `json:"meta"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		if err := s.svc.SaveMeta(body.Path, &body.Meta); err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))

	s.mux.HandleFunc("/api/v1/file/snapshots", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		snaps, err := s.svc.ListSnapshots(r.URL.Query().Get("path"))
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, map[string]any{"snapshots": snaps})
	}))

	s.mux.HandleFunc("/api/v1/file/restore", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		var body struct {
			Path   string `json:"path"`
			SnapID string `json:"snapId"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		res, err := s.svc.RestoreSnapshot(r.Context(), body.Path, body.SnapID)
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

	s.mux.HandleFunc("/api/v1/export", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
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
			w.Header().Set("Content-Type", ctype)
			w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filepath.Base(fname)))
			_, _ = w.Write(data)
			return
		}
		outRel, logStr, err := s.svc.ExportToWorkspace(ctx, body.SrcPath, body.Content, body.Request)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "outPath": outRel, "log": logStr})
	}))

	s.mux.HandleFunc("/api/v1/import", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		if err := r.ParseMultipartForm(64 << 20); err != nil {
			writeErr(w, 400, err)
			return
		}
		f, hdr, err := r.FormFile("file")
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		defer f.Close()
		parts := r.FormValue("parts")
		targetRel := r.FormValue("targetPath")
		tmpDir, err := os.MkdirTemp("", "tymp-up-*")
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		defer os.RemoveAll(tmpDir)
		upPath := filepath.Join(tmpDir, filepath.Base(hdr.Filename))
		outF, err := os.Create(upPath)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		_, _ = io.Copy(outF, f)
		outF.Close()

		ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
		defer cancel()
		tympText, logStr, err := s.svc.Converter.ImportToTymp(ctx, upPath, parts)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		if targetRel == "" {
			targetRel = strings.TrimSuffix(filepath.Base(hdr.Filename), filepath.Ext(hdr.Filename)) + ".tymp"
		}
		if _, err := s.svc.SaveScore(targetRel, tympText, "import"); err != nil {
			writeErr(w, 400, err)
			return
		}
		res, err := s.svc.OpenScore(ctx, targetRel)
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, map[string]any{"file": res, "log": logStr})
	}))

	// SoundFont streaming (MS Basic.sf3 with Range/ETag)
	s.mux.HandleFunc("/api/v1/audio/soundfont", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		s.svc.Audio.ServeSoundFont(w, r)
	}))

	// SV2 live bridge endpoints (pre-write confirmation enforced!)
	s.mux.HandleFunc("/api/v1/sv2/instances", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		list, err := s.svc.Sv2Bridge.ListInstances()
		if err != nil {
			writeErr(w, 500, err)
			return
		}
		writeJSON(w, 200, map[string]any{"instances": list, "bridgeDir": s.svc.Sv2Bridge.Dir()})
	}))

	s.mux.HandleFunc("/api/v1/sv2/prepare", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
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

	s.mux.HandleFunc("/api/v1/sv2/confirm", s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ *auth.Session) {
		var body struct {
			ConfirmToken string `json:"confirmToken"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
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

	// Antigravity AI endpoints (4-tier permission system incl. Full-Access elevation & rollback)
	s.mux.HandleFunc("/api/v1/ai/status", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		elev, until := s.svc.Auth.IsElevated(sess.ID)
		untilStr := ""
		if elev {
			untilStr = until.Format(time.RFC3339)
		}
		writeJSON(w, 200, map[string]any{
			"status":        s.svc.AI.Status(),
			"elevated":      elev,
			"elevatedUntil": untilStr,
		})
	}))

	s.mux.HandleFunc("/api/v1/ai/elevate", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		var body struct {
			Secret     string `json:"secret"`
			TTLMinutes int    `json:"ttlMinutes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		until, err := s.svc.ElevateSession(sess.ID, body.Secret, body.TTLMinutes)
		if err != nil {
			code := 403
			if errors.Is(err, auth.ErrUnauthorized) {
				code = 401
			}
			writeErr(w, code, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "elevatedUntil": until})
	}))

	s.mux.HandleFunc("/api/v1/ai/chat", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		var req ai.ChatRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&req); err != nil {
			writeErr(w, 400, err)
			return
		}
		req.SessionID = sess.ID
		elev, _ := s.svc.Auth.IsElevated(sess.ID)
		req.HasValidElevationToken = elev || s.svc.Opts.IsDesktop
		turnID, err := s.svc.AI.StartChat(req)
		if err != nil {
			code := 400
			if errors.Is(err, ai.ErrFullAccessDisabled) || errors.Is(err, ai.ErrElevationRequired) {
				code = 403
			}
			writeErr(w, code, err)
			return
		}
		writeJSON(w, 200, map[string]string{"turnId": turnID})
	}))

	s.mux.HandleFunc("/api/v1/ai/kill", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		var body struct {
			TurnID string `json:"turnId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		ok := s.svc.AI.KillTurn(body.TurnID, sess.ID)
		writeJSON(w, 200, map[string]bool{"killed": ok})
	}))

	s.mux.HandleFunc("/api/v1/ai/proposals/", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		tail := strings.TrimPrefix(r.URL.Path, "/api/v1/ai/proposals/")
		parts := strings.Split(tail, "/")
		if len(parts) != 2 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		id, action := parts[0], parts[1]
		switch action {
		case "accept":
			p, err := s.svc.AI.AcceptProposal(id, sess.ID)
			if err != nil {
				writeErr(w, 404, err)
				return
			}
			s.svc.Broadcast(app.Event{Topic: "file_changed", Data: map[string]string{"path": p.FilePath, "source": "ai-accept"}})
			writeJSON(w, 200, p)
		case "reject":
			p, err := s.svc.AI.RejectProposal(id, sess.ID)
			if err != nil {
				writeErr(w, 404, err)
				return
			}
			writeJSON(w, 200, p)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))

	s.mux.HandleFunc("/api/v1/ai/turns/", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		tail := strings.TrimPrefix(r.URL.Path, "/api/v1/ai/turns/")
		parts := strings.Split(tail, "/")
		if len(parts) == 2 && parts[1] == "rollback" {
			tr, err := s.svc.AI.RollbackTurn(parts[0], sess.ID)
			if err != nil {
				writeErr(w, 404, err)
				return
			}
			s.svc.Broadcast(app.Event{Topic: "file_changed", Data: map[string]string{"path": tr.FilePath, "source": "ai-rollback"}})
			writeJSON(w, 200, tr)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))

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
	}
}

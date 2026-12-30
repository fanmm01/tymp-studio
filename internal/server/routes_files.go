package server

import (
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
	"strings"
	"time"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/workspace"
)

func (s *HTTPServer) registerFileRoutes() {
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

	s.mux.HandleFunc("/api/v1/file/snapshot-content", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodGet {
			writeErr(w, 405, errors.New("GET only"))
			return
		}
		svc, ok := s.scopedService(w, sess)
		if !ok {
			return
		}
		rel := r.URL.Query().Get("path")
		snapID := r.URL.Query().Get("snapId")
		content, err := svc.ReadSnapshot(rel, snapID)
		if err != nil {
			code := 400
			if errors.Is(err, workspace.ErrNotFound) {
				code = http.StatusNotFound
			} else if errors.Is(err, workspace.ErrPathEscape) {
				code = http.StatusForbidden
			}
			writeErr(w, code, err)
			return
		}
		writeJSON(w, 200, map[string]any{"path": rel, "snapId": snapID, "content": content})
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

		var rawName, parts, targetRel, svpOptsRaw string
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
			svpOptsRaw = r.FormValue("svpOptions")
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
			if rawHdr := r.Header.Get("X-Svp-Options"); rawHdr != "" {
				if dec, err := url.QueryUnescape(rawHdr); err == nil {
					svpOptsRaw = dec
				} else {
					svpOptsRaw = rawHdr
				}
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
		var imp *app.ImportResult
		if strings.EqualFold(filepath.Ext(upPath), ".svp") && strings.TrimSpace(svpOptsRaw) != "" {
			var svpOpts converter.SvpImportOptions
			if err := json.Unmarshal([]byte(svpOptsRaw), &svpOpts); err != nil {
				writeErr(w, 400, fmt.Errorf("解析 SVP 导入选项失败: %w", err))
				return
			}
			if strings.TrimSpace(svpOpts.TargetPath) == "" && strings.TrimSpace(targetRel) != "" {
				svpOpts.TargetPath = targetRel
			}
			if len(svpOpts.TrackIndices) == 0 && strings.TrimSpace(parts) != "" {
				svpOpts.TrackIndices = converter.ParsePartsOption(parts)
			}
			imp, err = usvc.ImportSvpLocal(ctx, upPath, svpOpts)
		} else {
			imp, err = usvc.ImportLocalFile(ctx, upPath, targetRel, parts)
		}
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
}

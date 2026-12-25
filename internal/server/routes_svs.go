package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/sv2"
	"tymp-studio/internal/svs"
)

func (s *HTTPServer) registerSVSRoutes() {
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
}

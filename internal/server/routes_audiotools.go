package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
	"tymp-studio/internal/audiotools"
	"tymp-studio/internal/auth"
)

func (s *HTTPServer) registerAudioToolsRoutes() {
	// Cap concurrent buffered audio uploads to 2 to bound server heap under concurrent load
	uploadSem := make(chan struct{}, 2)

	s.mux.HandleFunc("/api/v1/audiotools/status", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.AudioTools == nil {
			writeJSON(w, 200, audiotools.Status{Available: false, Models: audiotools.PresetModels()})
			return
		}
		isPriv := s.svc.Opts.IsDesktop || sess == nil || sess.Role != auth.RoleUser
		refresh := isPriv && r.URL.Query().Get("refresh") == "1"
		st := s.svc.AudioTools.Status(r.Context(), refresh)
		if !isPriv {
			// Redact all host paths, admin download progress/URLs, and raw probe internals
			st.WorkerScript = ""
			st.PythonPath = ""
			st.ModelsDir = ""
			st.InstallProgress = nil
			if !st.Available && st.RuntimeHint != "" {
				st.RuntimeHint = "服务端 ONNX 音频引擎未就绪，可使用端侧 DSP 模式"
			}
			for i := range st.Models {
				st.Models[i].FilePath = ""
			}
		}
		writeJSON(w, 200, st)
	}))

	s.mux.HandleFunc("/api/v1/audiotools/models/install", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.AudioTools == nil {
			writeErr(w, http.StatusServiceUnavailable, fmt.Errorf("音频工具服务未启用"))
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可安装/导入服务端 ONNX 模型"))
			return
		}
		ct := strings.ToLower(r.Header.Get("Content-Type"))
		if strings.HasPrefix(ct, "multipart/form-data") {
			r.Body = http.MaxBytesReader(w, r.Body, audiotools.MaxModelBytes+(4<<20))
			if err := r.ParseMultipartForm(32 << 20); err != nil {
				writeErr(w, 400, err)
				return
			}
			if r.MultipartForm != nil {
				defer r.MultipartForm.RemoveAll()
			}
			f, hdr, err := r.FormFile("file")
			if err != nil {
				writeErr(w, 400, fmt.Errorf("请上传 .onnx 模型文件"))
				return
			}
			defer f.Close()
			cat := strings.TrimSpace(r.FormValue("category"))
			info, err := s.svc.AudioTools.ImportOnnxFile(hdr.Filename, cat, f)
			if err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "model": info})
			return
		}
		var body struct {
			PresetID string `json:"presetId"`
			URL      string `json:"url"`
			Name     string `json:"name"`
			Category string `json:"category"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeErr(w, 400, err)
			return
		}
		if u := strings.TrimSpace(body.URL); u != "" {
			id, err := s.svc.AudioTools.StartInstallFromURL(u, strings.TrimSpace(body.Name), strings.TrimSpace(body.Category))
			if err != nil {
				writeErr(w, 400, err)
				return
			}
			writeJSON(w, 202, map[string]any{"ok": true, "started": true, "modelId": id})
			return
		}
		if err := s.svc.AudioTools.StartInstallPreset(strings.TrimSpace(body.PresetID)); err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 202, map[string]any{"ok": true, "started": true, "presetId": body.PresetID})
	}))

	s.mux.HandleFunc("/api/v1/audiotools/models/cancel", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可取消下载"))
			return
		}
		cancelled := s.svc.AudioTools != nil && s.svc.AudioTools.CancelInstall()
		writeJSON(w, 200, map[string]any{"ok": true, "cancelled": cancelled})
	}))

	s.mux.HandleFunc("/api/v1/audiotools/models", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodDelete {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.AudioTools == nil {
			writeErr(w, http.StatusServiceUnavailable, fmt.Errorf("音频工具服务未启用"))
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可卸载模型"))
			return
		}
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			writeErr(w, 400, fmt.Errorf("缺少模型 id 参数"))
			return
		}
		if err := s.svc.AudioTools.DeleteModel(id); err != nil {
			writeErr(w, 400, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	}))

	s.mux.HandleFunc("/api/v1/audiotools/unload", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !s.svc.Opts.IsDesktop && sess != nil && sess.Role == auth.RoleUser {
			writeErr(w, http.StatusForbidden, fmt.Errorf("仅管理员或桌面端可释放进程"))
			return
		}
		if s.svc.AudioTools != nil {
			s.svc.AudioTools.UnloadWorker()
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	}))

	writeAudioOpErr := func(w http.ResponseWriter, isPriv bool, label string, err error) {
		if errors.Is(err, audiotools.ErrInvalidInput) {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if errors.Is(err, context.DeadlineExceeded) {
			writeErr(w, http.StatusGatewayTimeout, fmt.Errorf("%s超时，请尝试缩短音频时长或改用端侧 DSP 模式", label))
			return
		}
		if !isPriv {
			log.Printf("[audiotools] %s failed: %v", label, err)
			writeErr(w, http.StatusInternalServerError, fmt.Errorf("%s失败，请检查 WAV 格式或稍后重试", label))
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
	}

	s.mux.HandleFunc("/api/v1/audiotools/separate", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.AudioTools == nil {
			writeErr(w, http.StatusServiceUnavailable, fmt.Errorf("ONNX 音频分轨引擎未启用"))
			return
		}
		select {
		case uploadSem <- struct{}{}:
			defer func() { <-uploadSem }()
		default:
			writeErr(w, http.StatusTooManyRequests, fmt.Errorf("音频引擎繁忙，请等待当前分轨任务完成后再试"))
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, audiotools.MaxAudioUploadLen+1024)
		wavBytes, err := io.ReadAll(io.LimitReader(r.Body, audiotools.MaxAudioUploadLen+1))
		if err != nil {
			writeErr(w, 400, fmt.Errorf("读取音频数据失败: %w", err))
			return
		}
		if int64(len(wavBytes)) > audiotools.MaxAudioUploadLen {
			writeErr(w, http.StatusRequestEntityTooLarge, fmt.Errorf("音频数据超过 %d MiB 上限", audiotools.MaxAudioUploadLen>>20))
			return
		}
		mode := strings.TrimSpace(r.URL.Query().Get("mode"))
		customID := strings.TrimSpace(r.URL.Query().Get("modelId"))
		ctx, cancel := context.WithTimeout(r.Context(), 180*time.Second)
		defer cancel()
		isPriv := s.svc.Opts.IsDesktop || sess == nil || sess.Role != auth.RoleUser
		res, err := s.svc.AudioTools.Separate(ctx, wavBytes, audiotools.SeparateRequest{
			Mode:          mode,
			CustomModelID: customID,
		})
		if err != nil {
			writeAudioOpErr(w, isPriv, "ONNX 音频分轨", err)
			return
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", `attachment; filename="stems.zip"`)
		_, _ = w.Write(res.ZipBytes)
	}))

	s.mux.HandleFunc("/api/v1/audiotools/transcribe", s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if s.svc.AudioTools == nil {
			writeErr(w, http.StatusServiceUnavailable, fmt.Errorf("ONNX 音频转谱引擎未启用"))
			return
		}
		select {
		case uploadSem <- struct{}{}:
			defer func() { <-uploadSem }()
		default:
			writeErr(w, http.StatusTooManyRequests, fmt.Errorf("音频引擎繁忙，请稍后再试"))
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, audiotools.MaxAudioUploadLen+1024)
		wavBytes, err := io.ReadAll(io.LimitReader(r.Body, audiotools.MaxAudioUploadLen+1))
		if err != nil {
			writeErr(w, 400, fmt.Errorf("读取音频数据失败: %w", err))
			return
		}
		if int64(len(wavBytes)) > audiotools.MaxAudioUploadLen {
			writeErr(w, http.StatusRequestEntityTooLarge, fmt.Errorf("音频数据超过 %d MiB 上限", audiotools.MaxAudioUploadLen>>20))
			return
		}
		parseOptFloat := func(key string) (float64, error) {
			raw := strings.TrimSpace(r.URL.Query().Get(key))
			if raw == "" {
				return 0, nil
			}
			v, perr := strconv.ParseFloat(raw, 64)
			if perr != nil || math.IsNaN(v) || math.IsInf(v, 0) {
				return 0, fmt.Errorf("参数 %s 必须是有效有限数值", key)
			}
			return v, nil
		}
		onset, err := parseOptFloat("onset")
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		frame, err := parseOptFloat("frame")
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		minMs, err := parseOptFloat("minMs")
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
		defer cancel()
		isPriv := s.svc.Opts.IsDesktop || sess == nil || sess.Role != auth.RoleUser
		res, err := s.svc.AudioTools.TranscribeBasicPitch(ctx, wavBytes, onset, frame, minMs)
		if err != nil {
			writeAudioOpErr(w, isPriv, "Basic Pitch 转谱", err)
			return
		}
		writeJSON(w, 200, res)
	}))
}

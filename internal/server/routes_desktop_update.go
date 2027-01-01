package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
	"tymp-studio/internal/desktopupdater"
)

// registerDesktopUpdateRoutes exposes Desktop-only CORS-free release checking, verified installer
// download, Explorer reveal, and installer launch endpoints. Strictly unavailable (404) on remote servers.
func (s *HTTPServer) registerDesktopUpdateRoutes() {
	if !s.svc.Opts.IsDesktop || s.svc.DesktopUpdater == nil {
		return
	}

	s.mux.HandleFunc("/api/v1/desktop/update/status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, s.svc.DesktopUpdater.Status())
	})

	s.mux.HandleFunc("/api/v1/desktop/update/fetch-text", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			URL string `json:"url"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		res, err := s.svc.DesktopUpdater.FetchText(r.Context(), body.URL)
		if err != nil {
			writeErr(w, http.StatusBadGateway, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	})

	s.mux.HandleFunc("/api/v1/desktop/update/download", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var req desktopupdater.DownloadRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 32<<10)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		res, err := s.svc.DesktopUpdater.Download(r.Context(), req)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	})

	s.mux.HandleFunc("/api/v1/desktop/update/download-start", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var req desktopupdater.DownloadRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 32<<10)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		st, err := s.svc.DesktopUpdater.StartBackgroundDownload(req)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusAccepted, st)
	})

	s.mux.HandleFunc("/api/v1/desktop/update/cancel", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{
			"cancelled": s.svc.DesktopUpdater.Cancel(),
		})
	})

	s.mux.HandleFunc("/api/v1/desktop/update/launch", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			FileName        string `json:"fileName"`
			Silent          bool   `json:"silent"`
			QuitAfterLaunch bool   `json:"quitAfterLaunch"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		launchedPath, err := s.svc.DesktopUpdater.LaunchInstaller(body.FileName, body.Silent)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"launched": launchedPath,
			"quitting": body.QuitAfterLaunch,
		})
		if body.QuitAfterLaunch && s.onDesktopClose != nil {
			closeFn := s.onDesktopClose
			go func() {
				time.Sleep(250 * time.Millisecond)
				closeFn()
			}()
		}
	})

	s.mux.HandleFunc("/api/v1/desktop/update/reveal", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			FileName string `json:"fileName"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		p, err := s.svc.DesktopUpdater.RevealInFolder(body.FileName)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": p})
	})

	s.mux.HandleFunc("/api/v1/desktop/update/open-url", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var body struct {
			URL string `json:"url"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if body.URL == "" {
			writeErr(w, http.StatusBadRequest, errors.New("url is required"))
			return
		}
		if err := s.svc.DesktopUpdater.OpenExternalURL(body.URL); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
}

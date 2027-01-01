package desktopupdater

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestIsAllowedReleaseURLAndExternalOpen(t *testing.T) {
	allowed := []string{
		"https://xingxu-fz.fun/api/v1/releases/latest",
		"https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-v1.7.1-windows-amd64-setup.exe",
		"http://154.8.155.71:27865/api/v1/releases/latest",
		"http://154.8.155.71:27865/api/v1/releases/download/tymp-studio-v1.7.1-windows-amd64-setup.exe",
		"https://gitee.com/api/v5/repos/fan-yixu/tymp-studio/releases/latest",
		"https://api.github.com/repos/fanmm01/tymp-studio/releases/latest",
		"https://github.com/fanmm01/tymp-studio/releases/download/v1.7.1/tymp-studio-v1.7.1-windows-amd64-setup.exe",
		"https://objects.githubusercontent.com/github-production-release-asset-123/setup.exe",
		"https://release-assets.githubusercontent.com/foo/bar.exe",
	}
	for _, u := range allowed {
		if !IsAllowedReleaseURL(u) {
			t.Errorf("expected allowed release URL, rejected: %s", u)
		}
	}

	blocked := []string{
		"",
		"http://xingxu-fz.fun/api/v1/releases/latest", // HTTP downgrade
		"http://154.8.155.71:27865/api/v1/files",      // non-release path on fallback IP
		"http://154.8.155.71:9999/api/v1/releases/latest",
		"https://evil.example.com/setup.exe",
		"https://github.com.evil.org/setup.exe",
		"https://127.0.0.1/api/v1/releases/latest",
		"file:///C:/Windows/System32/calc.exe",
		"javascript:alert(1)",
	}
	for _, u := range blocked {
		if IsAllowedReleaseURL(u) {
			t.Errorf("expected blocked release URL, allowed: %s", u)
		}
	}

	if !IsAllowedOpenExternalURL("https://github.com/fanmm01/tymp-studio/releases") {
		t.Fatal("expected https URL allowed for external browser")
	}
	if IsAllowedOpenExternalURL("http://evil.example.com/") {
		t.Fatal("expected arbitrary http URL blocked for external browser")
	}
}

func TestDownloadVerifyMagicAndSHA256AndCancel(t *testing.T) {
	// Fake PE MZ payload (128 KB)
	pePayload := append([]byte{'M', 'Z', 0x90, 0x00}, bytes.Repeat([]byte{0x41}, 128*1024)...)
	peHashBytes := sha256.Sum256(pePayload)
	peHash := hex.EncodeToString(peHashBytes[:])

	// Fake ZIP payload
	zipPayload := append([]byte{'P', 'K', 0x03, 0x04}, bytes.Repeat([]byte{0x42}, 4096)...)
	zipHashBytes := sha256.Sum256(zipPayload)
	zipHash := hex.EncodeToString(zipHashBytes[:])

	slowGate := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"tag_name":"v1.7.1"}`))
		case "/setup.exe":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(pePayload)
		case "/portable.zip":
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write(zipPayload)
		case "/html-wall.exe":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte("<!DOCTYPE html><html><body>Login required</body></html>"))
		case "/not-pe.exe":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(bytes.Repeat([]byte("NOT_MZ_BINARY_DATA"), 32))
		case "/slow.exe":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write([]byte{'M', 'Z'})
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-slowGate:
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer func() {
		close(slowGate)
		srv.Close()
	}()

	dir := t.TempDir()
	var mu sync.Mutex
	var phases []string
	mgr := New(dir, func(ev ProgressEvent) {
		mu.Lock()
		phases = append(phases, ev.Phase)
		mu.Unlock()
	})
	mgr.AllowTestHTTP = true

	// 1. FetchText
	txt, err := mgr.FetchText(context.Background(), srv.URL+"/latest.json")
	if err != nil || txt.Status != 200 || !strings.Contains(txt.Text, "v1.7.1") {
		t.Fatalf("FetchText failed: res=%+v err=%v", txt, err)
	}

	// 2. Reject HTML login wall
	if _, err := mgr.Download(context.Background(), DownloadRequest{
		URL: srv.URL + "/html-wall.exe", Version: "1.7.1", FileName: "tymp-studio-v1.7.1-windows-amd64-setup.exe",
	}); err == nil || !strings.Contains(err.Error(), "ERR_HTML_RESPONSE") {
		t.Fatalf("expected ERR_HTML_RESPONSE, got: %v", err)
	}

	// 3. Reject non-MZ .exe
	if _, err := mgr.Download(context.Background(), DownloadRequest{
		URL: srv.URL + "/not-pe.exe", Version: "1.7.1", FileName: "tymp-studio-v1.7.1-windows-amd64-setup.exe",
	}); err == nil || !strings.Contains(err.Error(), "ERR_NOT_INSTALLER") {
		t.Fatalf("expected ERR_NOT_INSTALLER, got: %v", err)
	}

	// 4. Reject SHA-256 mismatch and leave zero leftover files
	if _, err := mgr.Download(context.Background(), DownloadRequest{
		URL:            srv.URL + "/setup.exe",
		Version:        "1.7.1",
		FileName:       "tymp-studio-v1.7.1-windows-amd64-setup.exe",
		ExpectedSHA256: strings.Repeat("0", 64),
	}); err == nil || !strings.Contains(err.Error(), "ERR_SHA256_MISMATCH") {
		t.Fatalf("expected ERR_SHA256_MISMATCH, got: %v", err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("expected temp file cleaned on mismatch, got %d files", len(entries))
	}

	// 5. Valid .exe download + exact SHA-256 match
	res, err := mgr.Download(context.Background(), DownloadRequest{
		URL:            srv.URL + "/setup.exe",
		Version:        "1.7.1",
		FileName:       "tymp-studio-v1.7.1-windows-amd64-setup.exe",
		ExpectedSHA256: peHash,
	})
	if err != nil {
		t.Fatalf("valid .exe download failed: %v", err)
	}
	if !res.SHA256Verified || res.SHA256 != peHash || res.Kind != "installer" || res.Bytes != int64(len(pePayload)) {
		t.Fatalf("unexpected download result: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(dir, res.FileName)); err != nil {
		t.Fatalf("downloaded installer missing: %v", err)
	}

	// 6. Valid portable ZIP download prunes previous installer
	zipRes, err := mgr.Download(context.Background(), DownloadRequest{
		URL:            srv.URL + "/portable.zip",
		Version:        "1.7.1",
		FileName:       "tymp-studio-v1.7.1-windows-amd64.zip",
		ExpectedSHA256: zipHash,
	})
	if err != nil || !zipRes.SHA256Verified || zipRes.Kind != "portable-zip" {
		t.Fatalf("valid zip download failed: res=%+v err=%v", zipRes, err)
	}
	if _, err := os.Stat(filepath.Join(dir, res.FileName)); !os.IsNotExist(err) {
		t.Fatalf("expected older installer pruned after new download")
	}

	// 7. LaunchInstaller rejects path traversal & non-.exe files
	if _, err := mgr.LaunchInstaller("../evil.exe", false); err == nil {
		t.Fatal("expected traversal rejection")
	}
	if _, err := mgr.LaunchInstaller(zipRes.FileName, false); err == nil {
		t.Fatal("expected non-.exe rejection on LaunchInstaller")
	}

	// 8. Cancel in-flight download cleanly
	done := make(chan error, 1)
	go func() {
		_, derr := mgr.Download(context.Background(), DownloadRequest{
			URL: srv.URL + "/slow.exe", Version: "1.7.1", FileName: "slow-setup.exe",
		})
		done <- derr
	}()
	time.Sleep(60 * time.Millisecond)
	if !mgr.Cancel() {
		t.Fatal("expected Cancel() to return true for active download")
	}
	if cerr := <-done; cerr == nil || !strings.Contains(cerr.Error(), "ERR_CANCELLED") {
		t.Fatalf("expected ERR_CANCELLED, got: %v", cerr)
	}

	mu.Lock()
	sawReady := false
	for _, p := range phases {
		if p == "ready" {
			sawReady = true
		}
	}
	mu.Unlock()
	if !sawReady {
		t.Fatalf("expected ready progress phase, got: %v", phases)
	}
}

func TestBackgroundDownloadRangeResumeAndReadyPersistence(t *testing.T) {
	payload := append([]byte{'M', 'Z', 0x90, 0x00}, bytes.Repeat([]byte{0x5A}, 256*1024)...)
	sum := sha256.Sum256(payload)
	wantSha := hex.EncodeToString(sum[:])

	var sawRange bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"v175-etag"`)
		if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
			sawRange = true
			http.ServeContent(w, r, "setup.exe", time.Now(), bytes.NewReader(payload))
			return
		}
		http.ServeContent(w, r, "setup.exe", time.Now(), bytes.NewReader(payload))
	}))
	defer srv.Close()

	dir := t.TempDir()
	// Pre-seed half-downloaded .part + matching .part.meta to exercise HTTP Range resume!
	half := len(payload) / 2
	fileName := "tymp-studio-v1.7.5-windows-amd64-setup.exe"
	if err := os.WriteFile(filepath.Join(dir, fileName+".part"), payload[:half], 0o600); err != nil {
		t.Fatalf("seed .part: %v", err)
	}
	writePartMeta(filepath.Join(dir, fileName+".part.meta"), srv.URL+"/setup.exe", wantSha, `"v175-etag"`)

	doneCh := make(chan ProgressEvent, 16)
	mgr := New(dir, func(ev ProgressEvent) {
		if ev.Phase == "ready" || ev.Phase == "error" {
			doneCh <- ev
		}
	})
	defer mgr.Close()
	mgr.AllowTestHTTP = true

	st, err := mgr.StartBackgroundDownload(DownloadRequest{
		URL:            srv.URL + "/setup.exe",
		Version:        "1.7.5",
		FileName:       fileName,
		ExpectedSHA256: wantSha,
	})
	if err != nil || !st.Downloading {
		t.Fatalf("StartBackgroundDownload failed: st=%+v err=%v", st, err)
	}

	select {
	case ev := <-doneCh:
		if ev.Phase != "ready" || !ev.Resumed {
			t.Fatalf("expected resumed ready event, got %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for background download")
	}

	if !sawRange {
		t.Fatal("expected HTTP Range header during resume")
	}

	// Verify ready.json survives creating a brand-new Manager (app restart simulation)
	mgr2 := New(dir, nil)
	defer mgr2.Close()
	st2 := mgr2.Status()
	if st2.ReadyFile == nil || st2.ReadyFile.FileName != fileName || st2.ReadyFile.Version != "1.7.5" || !st2.ReadyFile.SHA256Verified {
		t.Fatalf("expected persisted ready file restored across restart, got: %+v", st2.ReadyFile)
	}
}

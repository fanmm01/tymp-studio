package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
)

func TestServerHostedReleasesEndpoints(t *testing.T) {
	wsDir := t.TempDir()
	relDir := t.TempDir()

	apkBytes := append([]byte{'P', 'K', 0x03, 0x04}, []byte(strings.Repeat("A", 128))...)
	if err := os.WriteFile(filepath.Join(relDir, "tymp-studio-android-release.apk"), apkBytes, 0o644); err != nil {
		t.Fatalf("write apk: %v", err)
	}
	shaContent := "10c186546ee718720f7d9b87890509a69b39df5dd3b3dbeeb8b0e1cf972dad77  tymp-studio-android-release.apk\n"
	if err := os.WriteFile(filepath.Join(relDir, "tymp-studio-android-release.apk.sha256"), []byte(shaContent), 0o644); err != nil {
		t.Fatalf("write sha256: %v", err)
	}
	if err := os.WriteFile(filepath.Join(relDir, "secret.json"), []byte(`{"token":"nope"}`), 0o644); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	manifestJSON := `{
		"tag_name": "v1.4.2",
		"name": "Tymp Studio v1.4.2",
		"body": "Auto-save fix",
		"published_at": "2026-12-12T19:00:00+08:00",
		"versionCode": 9,
		"assets": [
			{ "name": "tymp-studio-android-release.apk", "sha256": "10c186546ee718720f7d9b87890509a69b39df5dd3b3dbeeb8b0e1cf972dad77" },
			{ "name": "tymp-studio-android-release.apk.sha256" }
		]
	}`
	if err := os.WriteFile(filepath.Join(relDir, "latest.json"), []byte(manifestJSON), 0o644); err != nil {
		t.Fatalf("write latest.json: %v", err)
	}

	svc, err := app.NewService(app.Options{
		WorkspaceDir: wsDir,
		CoreDir:      "none",
		DisableAI:    true,
		AuthConfig: auth.Config{
			Enabled:        true,
			APITokenSHA256: auth.HashToken("test-token-123"),
			AllowedOrigins: []string{"https://xingxu-fz.fun", "https://localhost"},
			BindAddr:       "127.0.0.1:0",
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	hs := New(svc, nil)
	defer hs.Close()
	hs.SetReleasesDir(relDir)

	// 1. Public GET /api/v1/releases/latest works WITHOUT auth and resolves HTTPS proxy URLs from trusted loopback proxy + real sizes
	req := httptest.NewRequest(http.MethodGet, "/api/v1/releases/latest", nil)
	req.RemoteAddr = "127.0.0.1:41234"
	req.Host = "xingxu-fz.fun"
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Origin", "https://xingxu-fz.fun")
	rec := httptest.NewRecorder()
	hs.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for latest manifest, got %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://xingxu-fz.fun" {
		t.Fatalf("expected CORS header for xingxu-fz.fun, got %q", got)
	}
	var parsed hostedReleaseManifest
	if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("unmarshal latest manifest: %v", err)
	}
	if parsed.TagName != "v1.4.2" || len(parsed.Assets) != 2 {
		t.Fatalf("unexpected manifest: %+v", parsed)
	}
	wantApkURL := "https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-android-release.apk"
	if parsed.Assets[0].BrowserDownloadURL != wantApkURL {
		t.Fatalf("expected resolved apk URL %q, got %q", wantApkURL, parsed.Assets[0].BrowserDownloadURL)
	}
	if parsed.Assets[0].Size != int64(len(apkBytes)) {
		t.Fatalf("expected auto-filled apk size %d, got %d", len(apkBytes), parsed.Assets[0].Size)
	}

	// 2. Public APK download returns exact bytes and android package MIME type
	dlReq := httptest.NewRequest(http.MethodGet, "/api/v1/releases/download/tymp-studio-android-release.apk", nil)
	dlRec := httptest.NewRecorder()
	hs.Handler().ServeHTTP(dlRec, dlReq)
	if dlRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for apk download, got %d", dlRec.Code)
	}
	if ct := dlRec.Header().Get("Content-Type"); ct != "application/vnd.android.package-archive" {
		t.Fatalf("unexpected apk Content-Type: %q", ct)
	}
	if dlRec.Body.Len() != len(apkBytes) {
		t.Fatalf("expected %d apk bytes, got %d", len(apkBytes), dlRec.Body.Len())
	}

	// 3. Reject latest.json, disallowed extensions, and path traversal attempts
	for _, bad := range []string{"latest.json", "secret.json", "..%2Fsecret.json", ".hidden"} {
		badReq := httptest.NewRequest(http.MethodGet, "/api/v1/releases/download/"+bad, nil)
		badRec := httptest.NewRecorder()
		hs.Handler().ServeHTTP(badRec, badReq)
		if badRec.Code != http.StatusBadRequest && badRec.Code != http.StatusNotFound {
			t.Fatalf("expected 400/404 for %q, got %d", bad, badRec.Code)
		}
	}

	// 4. Unconfigured releasesDir returns 404 cleanly
	hs.SetReleasesDir("")
	noRec := httptest.NewRecorder()
	hs.Handler().ServeHTTP(noRec, httptest.NewRequest(http.MethodGet, "/api/v1/releases/latest", nil))
	if noRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when releasesDir unset, got %d", noRec.Code)
	}
}

func TestServerHostedReleasesDeltaAssetsAndManifest(t *testing.T) {
	wsDir := t.TempDir()
	relDir := t.TempDir()

	deltaBytes := append([]byte("TYMPDLT1"), []byte(strings.Repeat("D", 96))...)
	webDeltaBytes := append([]byte{'P', 'K', 0x03, 0x04}, []byte(strings.Repeat("W", 80))...)
	if err := os.WriteFile(filepath.Join(relDir, "tymp-studio-1.7.4-to-1.7.5.apkdelta"), deltaBytes, 0o644); err != nil {
		t.Fatalf("write apkdelta: %v", err)
	}
	if err := os.WriteFile(filepath.Join(relDir, "tymp-studio-v1.7.4-to-1.7.5-web-ota-delta.zip"), webDeltaBytes, 0o644); err != nil {
		t.Fatalf("write web delta: %v", err)
	}
	manifestJSON := `{
		"tag_name": "v1.7.5",
		"versionCode": 24,
		"apkDeltas": [{
			"fromVersionCode": 23,
			"fromVersion": "1.7.4",
			"fromSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			"name": "tymp-studio-1.7.4-to-1.7.5.apkdelta",
			"patchSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			"targetSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
			"targetSize": 41500000
		}],
		"webBundleDeltas": [{
			"fromVersion": "1.7.4",
			"toVersion": "1.7.5",
			"name": "tymp-studio-v1.7.4-to-1.7.5-web-ota-delta.zip",
			"sha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
			"minNativeVersionCode": 23
		}],
		"assets": []
	}`
	if err := os.WriteFile(filepath.Join(relDir, "latest.json"), []byte(manifestJSON), 0o644); err != nil {
		t.Fatalf("write latest.json: %v", err)
	}

	svc, err := app.NewService(app.Options{
		WorkspaceDir: wsDir,
		CoreDir:      "none",
		DisableAI:    true,
		AuthConfig:   auth.Config{BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	hs := New(svc, nil)
	defer hs.Close()
	hs.SetReleasesDir(relDir)
	hs.SetPublicBaseURL("https://xingxu-fz.fun")

	rec := httptest.NewRecorder()
	hs.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/releases/latest", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("latest status %d: %s", rec.Code, rec.Body.String())
	}
	var parsed hostedReleaseManifest
	if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(parsed.ApkDeltas) != 1 || parsed.ApkDeltas[0].PatchSize != int64(len(deltaBytes)) {
		t.Fatalf("unexpected apkDeltas: %+v", parsed.ApkDeltas)
	}
	if parsed.ApkDeltas[0].URL != "https://xingxu-fz.fun/api/v1/releases/download/tymp-studio-1.7.4-to-1.7.5.apkdelta" {
		t.Fatalf("unexpected apkDelta URL: %q", parsed.ApkDeltas[0].URL)
	}
	if len(parsed.WebBundleDeltas) != 1 || parsed.WebBundleDeltas[0].Size != int64(len(webDeltaBytes)) {
		t.Fatalf("unexpected webBundleDeltas: %+v", parsed.WebBundleDeltas)
	}

	dlRec := httptest.NewRecorder()
	hs.Handler().ServeHTTP(dlRec, httptest.NewRequest(http.MethodGet, "/api/v1/releases/download/tymp-studio-1.7.4-to-1.7.5.apkdelta", nil))
	if dlRec.Code != http.StatusOK || dlRec.Body.Len() != len(deltaBytes) {
		t.Fatalf("expected 200 and %d delta bytes, got %d (%d B)", len(deltaBytes), dlRec.Code, dlRec.Body.Len())
	}
}

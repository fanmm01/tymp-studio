package server_test

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/server"
)

func TestDesktopUpdateRoutesStrictlyDesktopOnlyAndValidated(t *testing.T) {
	// 1. Remote server (IsDesktop: false) must return 404 for all /api/v1/desktop/update/* routes
	wsRemote := t.TempDir()
	svcRemote, err := app.NewService(app.Options{
		WorkspaceDir: wsRemote,
		CoreDir:      serverTestCoreDir(t),
		DisableAI:    true,
		IsDesktop:    false,
		AuthConfig:   auth.Config{BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatalf("init remote service: %v", err)
	}
	hsRemote := server.New(svcRemote, nil)
	defer func() { hsRemote.Close(); svcRemote.Close() }()

	rec := httptest.NewRecorder()
	hsRemote.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/update/status", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 on remote server for desktop updater route, got %d", rec.Code)
	}

	// 2. Desktop mode (IsDesktop: true) enforces token & validates URLs/filenames
	wsDesk := t.TempDir()
	updDir := t.TempDir()
	svcDesk, err := app.NewService(app.Options{
		WorkspaceDir: wsDesk,
		CoreDir:      serverTestCoreDir(t),
		UpdatesDir:   updDir,
		DisableAI:    true,
		IsDesktop:    true,
	})
	if err != nil {
		t.Fatalf("init desktop service: %v", err)
	}
	hsDesk := server.New(svcDesk, nil)
	hsDesk.SetDesktopToken("secret-desk-tok")
	defer func() { hsDesk.Close(); svcDesk.Close() }()

	// Missing token -> 403
	recNoTok := httptest.NewRecorder()
	hsDesk.Handler().ServeHTTP(recNoTok, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:29999/api/v1/desktop/update/status", nil))
	if recNoTok.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without desktop token, got %d", recNoTok.Code)
	}

	// Non-loopback host even with valid token -> 403 (DNS-rebinding protection)
	reqBadHost := httptest.NewRequest(http.MethodGet, "http://evil.example.com/api/v1/desktop/update/status", nil)
	reqBadHost.Header.Set("X-Tymp-Desktop-Token", "secret-desk-tok")
	recBadHost := httptest.NewRecorder()
	hsDesk.Handler().ServeHTTP(recBadHost, reqBadHost)
	if recBadHost.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback host, got %d", recBadHost.Code)
	}

	// Valid loopback host + token -> 200 status
	reqStatus := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:29999/api/v1/desktop/update/status", nil)
	reqStatus.Header.Set("X-Tymp-Desktop-Token", "secret-desk-tok")
	recStatus := httptest.NewRecorder()
	hsDesk.Handler().ServeHTTP(recStatus, reqStatus)
	if recStatus.Code != http.StatusOK || !bytes.Contains(recStatus.Body.Bytes(), []byte(`"platform"`)) {
		t.Fatalf("expected 200 status JSON, got %d: %s", recStatus.Code, recStatus.Body.String())
	}

	// Untrusted host -> rejected (502)
	reqBadURL := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:29999/api/v1/desktop/update/fetch-text", bytes.NewBufferString(`{"url":"https://evil.example.com/latest.json"}`))
	reqBadURL.Header.Set("X-Tymp-Desktop-Token", "secret-desk-tok")
	recBadURL := httptest.NewRecorder()
	hsDesk.Handler().ServeHTTP(recBadURL, reqBadURL)
	if recBadURL.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 for untrusted URL, got %d: %s", recBadURL.Code, recBadURL.Body.String())
	}

	// Path traversal launch -> rejected (400)
	reqBadLaunch := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:29999/api/v1/desktop/update/launch", bytes.NewBufferString(`{"fileName":"../../calc.exe"}`))
	reqBadLaunch.Header.Set("X-Tymp-Desktop-Token", "secret-desk-tok")
	recBadLaunch := httptest.NewRecorder()
	hsDesk.Handler().ServeHTTP(recBadLaunch, reqBadLaunch)
	if recBadLaunch.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal launch, got %d: %s", recBadLaunch.Code, recBadLaunch.Body.String())
	}
}

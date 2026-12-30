package server_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/server"
)

func TestHTTPImportSvpWithDefaultAndCustomOptions(t *testing.T) {
	ws := t.TempDir()
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      serverTestCoreDir(t),
		DisableAI:    true,
		IsDesktop:    false,
		AuthConfig: auth.Config{
			BindAddr:       "127.0.0.1:0",
			AllowedOrigins: []string{"https://localhost"},
		},
	})
	if err != nil {
		t.Fatalf("init service: %v", err)
	}
	hs := server.New(svc, nil)
	defer func() { hs.Close(); svc.Close() }()

	svpBytes, err := os.ReadFile(filepath.Join("..", "converter", "testdata", "svp", "basic_sv2_multi_track.svp"))
	if err != nil {
		t.Fatalf("read svp fixture: %v", err)
	}

	// 1. Direct binary upload without options (default import)
	req1 := httptest.NewRequest(http.MethodPost, "/api/v1/import", bytes.NewReader(svpBytes))
	req1.Header.Set("Content-Type", "application/octet-stream")
	req1.Header.Set("X-Filename", url.QueryEscape("夜光.svp"))
	rec1 := httptest.NewRecorder()
	hs.Handler().ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("expected 200 for default .svp import, got %d: %s", rec1.Code, rec1.Body.String())
	}
	var resp1 struct {
		File struct {
			Path    string `json:"path"`
			Content string `json:"content"`
		} `json:"file"`
		Log string `json:"log"`
	}
	if err := json.Unmarshal(rec1.Body.Bytes(), &resp1); err != nil {
		t.Fatalf("decode resp1: %v", err)
	}
	if resp1.File.Path != "夜光.tymp" {
		t.Fatalf("expected path 夜光.tymp, got %q", resp1.File.Path)
	}
	if !strings.Contains(resp1.File.Content, "|=bA") || !strings.Contains(resp1.File.Content, "褪[p:t u i]") {
		t.Fatalf("unexpected imported .tymp content:\n%s", resp1.File.Content)
	}

	// 2. Binary upload with X-Svp-Options (select Track #1 only as Lead Vocal + override key |=G + custom targetPath)
	optsJSON := `{"trackIndices":[1],"keyMode":"manual","manualKey":"G","targetPath":"harmony_only.tymp"}`
	req2 := httptest.NewRequest(http.MethodPost, "/api/v1/import", bytes.NewReader(svpBytes))
	req2.Header.Set("Content-Type", "application/octet-stream")
	req2.Header.Set("X-Filename", url.QueryEscape("夜光.svp"))
	req2.Header.Set("X-Svp-Options", url.QueryEscape(optsJSON))
	rec2 := httptest.NewRecorder()
	hs.Handler().ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 for custom X-Svp-Options import, got %d: %s", rec2.Code, rec2.Body.String())
	}
	var resp2 struct {
		File struct {
			Path    string `json:"path"`
			Content string `json:"content"`
		} `json:"file"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &resp2); err != nil {
		t.Fatalf("decode resp2: %v", err)
	}
	if resp2.File.Path != "harmony_only.tymp" {
		t.Fatalf("expected harmony_only.tymp, got %q", resp2.File.Path)
	}
	if !strings.Contains(resp2.File.Content, "|=G") {
		t.Fatalf("expected overridden key |=G:\n%s", resp2.File.Content)
	}
	if strings.Contains(resp2.File.Content, "[/*Harmony") {
		t.Fatalf("expected single track only without Harmony section:\n%s", resp2.File.Content)
	}

	// 3. CORS preflight must advertise X-Svp-Options
	reqOpt := httptest.NewRequest(http.MethodOptions, "/api/v1/import", nil)
	reqOpt.Header.Set("Origin", "https://localhost")
	recOpt := httptest.NewRecorder()
	hs.Handler().ServeHTTP(recOpt, reqOpt)
	allowHdr := recOpt.Header().Get("Access-Control-Allow-Headers")
	if !strings.Contains(allowHdr, "X-Svp-Options") {
		t.Fatalf("expected Access-Control-Allow-Headers to contain X-Svp-Options, got %q", allowHdr)
	}
}

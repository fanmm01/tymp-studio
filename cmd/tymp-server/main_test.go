package main

import (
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

func TestParseOptionsDefaultListenIsPublicHighPort(t *testing.T) {
	t.Setenv("TYMP_LISTEN", "")
	t.Setenv("TYMP_AGY_PATH", "")
	opts, err := parseOptions(nil)
	if err != nil {
		t.Fatalf("parseOptions(nil) failed: %v", err)
	}
	if opts.listen != "0.0.0.0:27865" {
		t.Fatalf("expected default headless listen 0.0.0.0:27865, got %q", opts.listen)
	}

	// Backward-compatible JSON alias "agyPath" & env TYMP_AGY_PATH
	dir := t.TempDir()
	aliasCfg := filepath.Join(dir, "alias.json")
	if err := os.WriteFile(aliasCfg, []byte(`{"agyPath":"/usr/local/bin/agy-alias"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	ao, err := parseOptions([]string{"--config", aliasCfg})
	if err != nil || ao.agyPath != "/usr/local/bin/agy-alias" {
		t.Fatalf("expected agyPath alias applied, got %q err=%v", ao.agyPath, err)
	}
	bothCfg := filepath.Join(dir, "both.json")
	if err := os.WriteFile(bothCfg, []byte(`{"agy":"/opt/bin/agy","agyPath":"/ignored"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	bo, err := parseOptions([]string{"--config", bothCfg})
	if err != nil || bo.agyPath != "/opt/bin/agy" {
		t.Fatalf("expected primary agy key to take precedence, got %q err=%v", bo.agyPath, err)
	}
	t.Setenv("TYMP_AGY_PATH", "/env/bin/agy")
	eo, err := parseOptions(nil)
	if err != nil || eo.agyPath != "/env/bin/agy" {
		t.Fatalf("expected TYMP_AGY_PATH env applied, got %q err=%v", eo.agyPath, err)
	}
}

func TestParseOptionsConfigAndCLIOverride(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "server.json")
	raw := `{
		"listen": "0.0.0.0:9001",
		"workspace": "` + filepath.ToSlash(dir) + `",
		"coreDir": "none",
		"disableAi": true,
		"name": "Home NAS",
		"allowedOrigins": "https://pwa.example.com"
	}`
	if err := os.WriteFile(cfgPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	opts, err := parseOptions([]string{"--config", cfgPath, "--listen", "127.0.0.1:9999"})
	if err != nil {
		t.Fatalf("parseOptions failed: %v", err)
	}
	if opts.listen != "127.0.0.1:9999" {
		t.Fatalf("CLI flag should override config listen, got %q", opts.listen)
	}
	if opts.coreDir != "none" || !opts.disableAI || opts.nodeName != "Home NAS" {
		t.Fatalf("config fields not applied: %+v", opts)
	}

	origins := mergeAllowedOrigins(opts.allowedOrigins, !opts.noDefaultMobileOrigins)
	joined := strings.Join(origins, ",")
	for _, want := range []string{"https://localhost", "capacitor://localhost", "https://pwa.example.com"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected origin %q in %v", want, origins)
		}
	}

	noDef := mergeAllowedOrigins("https://only.example.com/", false)
	if len(noDef) != 1 || noDef[0] != "https://only.example.com" {
		t.Fatalf("unexpected no-default origins: %v", noDef)
	}
}

func TestBuildPairingURI(t *testing.T) {
	uri := buildPairingURI("https://music.example.com/", "Studio PC", "tymp_abc123")
	if !strings.HasPrefix(uri, "tymp://pair?") {
		t.Fatalf("unexpected URI prefix: %s", uri)
	}
	parsed, err := url.Parse(strings.Replace(uri, "tymp:", "https:", 1))
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Query().Get("url") != "https://music.example.com" {
		t.Fatalf("bad url param: %q", parsed.Query().Get("url"))
	}
	if parsed.Query().Get("name") != "Studio PC" {
		t.Fatalf("bad name param: %q", parsed.Query().Get("name"))
	}
	if parsed.Query().Get("token") != "tymp_abc123" {
		t.Fatalf("bad token param: %q", parsed.Query().Get("token"))
	}

	noTok := buildPairingURI("https://music.example.com", "Studio PC", "")
	if strings.Contains(noTok, "token=") {
		t.Fatalf("URI must omit token when empty: %s", noTok)
	}
}

func TestHeadlessZeroCoreAndDisableAI(t *testing.T) {
	ws := t.TempDir()
	score := "Demo by Test\ninstruments: PNO\n{ |4/4 |=C |vb120 }||\nLV||1   2   3   4   \n}||\n"
	if err := os.WriteFile(filepath.Join(ws, "song.tymp"), []byte(score), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := app.NewService(app.Options{
		WorkspaceDir:      ws,
		CoreDir:           "none",
		DisableAI:         true,
		AllowAIFullAccess: true, // must be forced false when DisableAI=true
		IsDesktop:         false,
		AuthConfig: auth.Config{
			Enabled:        false,
			BindAddr:       "127.0.0.1:0",
			AllowedOrigins: mergeAllowedOrigins("", true),
		},
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	defer svc.Close()

	hs := server.New(svc, nil)
	defer hs.Close()
	ts := httptest.NewServer(hs.Handler())
	defer ts.Close()

	// 1. Headless root descriptor
	rRoot, err := http.Get(ts.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	var rootDoc map[string]any
	_ = json.NewDecoder(rRoot.Body).Decode(&rootDoc)
	rRoot.Body.Close()
	if rRoot.StatusCode != 200 || rootDoc["service"] != "tymp-server" || rootDoc["headless"] != true {
		t.Fatalf("unexpected headless root: status=%d doc=%v", rRoot.StatusCode, rootDoc)
	}

	// 2. /api/v1/ping includes X-Tymp-API-Version, apiVersion=1, headless=true, core=false, agy=false
	rPing, err := http.Get(ts.URL + "/api/v1/ping")
	if err != nil {
		t.Fatal(err)
	}
	var pingDoc struct {
		OK           bool            `json:"ok"`
		APIVersion   int             `json:"apiVersion"`
		Headless     bool            `json:"headless"`
		Capabilities map[string]bool `json:"capabilities"`
	}
	_ = json.NewDecoder(rPing.Body).Decode(&pingDoc)
	rPing.Body.Close()
	if got := rPing.Header.Get("X-Tymp-API-Version"); got != "1" {
		t.Fatalf("expected X-Tymp-API-Version=1, got %q", got)
	}
	if !pingDoc.OK || pingDoc.APIVersion != 1 || !pingDoc.Headless {
		t.Fatalf("unexpected ping payload: %+v", pingDoc)
	}
	if pingDoc.Capabilities["core"] || pingDoc.Capabilities["agy"] {
		t.Fatalf("expected core=false & agy=false, got %+v", pingDoc.Capabilities)
	}

	// 3. GET /api/v1/file?raw=1 reads cleanly with zero parseError even without C99 core
	rFile, err := http.Get(ts.URL + "/api/v1/file?path=song.tymp&raw=1")
	if err != nil {
		t.Fatal(err)
	}
	var fileDoc struct {
		Path       string `json:"path"`
		Content    string `json:"content"`
		SHA256     string `json:"sha256"`
		ParseError string `json:"parseError"`
	}
	_ = json.NewDecoder(rFile.Body).Decode(&fileDoc)
	rFile.Body.Close()
	if rFile.StatusCode != 200 || fileDoc.Content != score || fileDoc.SHA256 == "" || fileDoc.ParseError != "" {
		t.Fatalf("unexpected raw file read: status=%d doc=%+v", rFile.StatusCode, fileDoc)
	}

	// 4. AI status & models reflect --disable-ai
	rAi, err := http.Get(ts.URL + "/api/v1/ai/status")
	if err != nil {
		t.Fatal(err)
	}
	var aiDoc struct {
		Status struct {
			HasAgy            bool `json:"hasAgy"`
			Disabled          bool `json:"disabled"`
			AllowAIFullAccess bool `json:"allowAiFullAccess"`
		} `json:"status"`
	}
	_ = json.NewDecoder(rAi.Body).Decode(&aiDoc)
	rAi.Body.Close()
	if aiDoc.Status.HasAgy || !aiDoc.Status.Disabled || aiDoc.Status.AllowAIFullAccess {
		t.Fatalf("expected AI disabled=true & hasAgy=false, got %+v", aiDoc)
	}
}

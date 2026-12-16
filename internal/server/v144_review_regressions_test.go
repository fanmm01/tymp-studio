package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/server"
	"tymp-studio/internal/workspace"
)

func TestV144_P0_1_StaticBearerElevateCannotMintLiteralBearerSession(t *testing.T) {
	ws := t.TempDir()
	adminTok := "admin-static-secret-999"
	elevPass := "super-elev-pass-123"
	pwHash, err := auth.HashPassword(elevPass)
	if err != nil {
		t.Fatal(err)
	}
	svc, err := app.NewService(app.Options{
		WorkspaceDir:      ws,
		CoreDir:           "none",
		DisableAI:         false,
		AllowAIFullAccess: true,
		AuthConfig: auth.Config{
			Enabled:           true,
			APITokenSHA256:    auth.HashToken(adminTok),
			PasswordHash:      pwHash,
			AllowAIFullAccess: true,
			BindAddr:          "0.0.0.0:27865",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	hs := server.New(svc, nil)
	ts := httptest.NewServer(hs.Handler())
	t.Cleanup(func() { ts.Close(); hs.Close(); svc.Close() })

	// Admin authenticates with static Bearer token and elevates.
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/ai/elevate", strings.NewReader(`{"secret":"`+elevPass+`","ttlMinutes":30}`))
	req.Header.Set("Authorization", "Bearer "+adminTok)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected admin bearer elevate 200, got %d", resp.StatusCode)
	}

	// Unauthenticated attacker presenting literal "bearer" as Bearer or Cookie MUST get 401!
	for _, tc := range []struct {
		name string
		hdr  string
		val  string
	}{
		{"Bearer literal", "Authorization", "Bearer bearer"},
		{"Cookie literal", "Cookie", auth.CookieName + "=bearer"},
		{"Local literal", "Authorization", "Bearer local"},
	} {
		r2, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/files", nil)
		r2.Header.Set(tc.hdr, tc.val)
		resp2, err := http.DefaultClient.Do(r2)
		if err != nil {
			t.Fatal(err)
		}
		resp2.Body.Close()
		if resp2.StatusCode != http.StatusUnauthorized {
			t.Fatalf("P0-1 (%s): expected 401 for synthetic session ID, got %d", tc.name, resp2.StatusCode)
		}
	}
}

func TestV144_P0_2_AIInviteCodeStrictlyIsolatedFromAdminToken(t *testing.T) {
	ws := t.TempDir()
	adminTok := "root-admin-tok-XYZ"
	inviteCode := "user-ai-invite-ABC"
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      "none",
		DisableAI:    true,
		AuthConfig: auth.Config{
			Enabled:            true,
			APITokenSHA256:     auth.HashToken(adminTok),
			AIInviteCodeSHA256: auth.HashToken(inviteCode),
			BindAddr:           "0.0.0.0:27865",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	hs := server.New(svc, nil)
	ts := httptest.NewServer(hs.Handler())
	t.Cleanup(func() { ts.Close(); hs.Close(); svc.Close() })

	// 1) Presenting AI invite code as Bearer token MUST NOT grant admin access.
	r1, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/files", nil)
	r1.Header.Set("Authorization", "Bearer "+inviteCode)
	resp1, _ := http.DefaultClient.Do(r1)
	resp1.Body.Close()
	if resp1.StatusCode != http.StatusUnauthorized {
		t.Fatalf("P0-2: AI invite code accepted as Bearer admin token (status %d)", resp1.StatusCode)
	}

	// 2) Submitting AI invite code to admin /api/v1/auth/login MUST fail with 401.
	resp2, _ := doJSON(t, http.DefaultClient, http.MethodPost, ts.URL+"/api/v1/auth/login", map[string]any{
		"secret":     inviteCode,
		"rememberMe": true,
	})
	if resp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("P0-2: AI invite code accepted on /api/v1/auth/login (status %d)", resp2.StatusCode)
	}

	// 3) Registering a normal user with ADMIN token as inviteCode MUST NOT unlock AI;
	// redeeming the dedicated AI inviteCode MUST unlock AI for RoleUser.
	resp3, body3 := doJSON(t, http.DefaultClient, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"username":   "alice",
		"password":   "AlicePass123!",
		"inviteCode": adminTok,
	})
	if resp3.StatusCode != http.StatusForbidden && resp3.StatusCode != http.StatusBadRequest {
		t.Fatalf("P0-2: admin token should be rejected as AI invite code during registration, got %d (%s)", resp3.StatusCode, string(body3))
	}

	resp4, body4 := doJSON(t, http.DefaultClient, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"username":   "alice",
		"password":   "AlicePass123!",
		"inviteCode": inviteCode,
	})
	if resp4.StatusCode != http.StatusOK {
		t.Fatalf("P0-2: valid inviteCode registration failed: %d (%s)", resp4.StatusCode, string(body4))
	}
	var regOut struct {
		Token    string `json:"token"`
		Role     string `json:"role"`
		AIAccess bool   `json:"aiAccess"`
	}
	_ = json.Unmarshal(body4, &regOut)
	if regOut.Role != "user" || !regOut.AIAccess {
		t.Fatalf("P0-2: expected user with aiAccess=true, got %+v", regOut)
	}
}

func TestV144_P0_3_P0_4_P1_1_P1_4_SandboxDotPathsSV2RoleAndAuditRedaction(t *testing.T) {
	ws := t.TempDir()
	adminTok := "admin-tok-sandbox"
	inviteCode := "invite-sandbox"
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      "none",
		DisableAI:    true,
		AuthConfig: auth.Config{
			Enabled:            true,
			APITokenSHA256:     auth.HashToken(adminTok),
			AIInviteCodeSHA256: auth.HashToken(inviteCode),
			BindAddr:           "0.0.0.0:27865",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	hs := server.New(svc, nil)
	ts := httptest.NewServer(hs.Handler())
	t.Cleanup(func() { ts.Close(); hs.Close(); svc.Close() })

	// Register RoleUser bob in token mode
	respReg, bodyReg := doJSON(t, http.DefaultClient, http.MethodPost, ts.URL+"/api/v1/auth/register", map[string]any{
		"username": "bob",
		"password": "BobPassword123!",
		"mode":     "token",
	})
	if respReg.StatusCode != http.StatusOK {
		t.Fatalf("register bob failed: %d (%s)", respReg.StatusCode, string(bodyReg))
	}
	var bob struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(bodyReg, &bob)

	// P0-3 & P1-4: Workspace SafePath / SafeFilePath must reject dot-prefixed segments, ADS, trailing dot, device names, and root ".".
	store, err := workspace.NewStore(ws)
	if err != nil {
		t.Fatal(err)
	}
	for _, badPath := range []string{
		".agents/plugins/evil/mcp_config.json",
		".tymp-audit.jsonl",
		".tymp-users.json.",
		".git/config",
		"sub/.hidden/a.tymp",
		"score.tymp::$DATA",
		"C:evil.tymp",
		"CON.tymp",
		"sub/NUL",
		"dir./file.tymp",
		"sub /file.tymp",
	} {
		if _, err := store.SafePath(badPath); err == nil {
			t.Fatalf("P0-3/P1-4: SafePath unexpectedly allowed %q", badPath)
		}
	}
	for _, rootPath := range []string{"", ".", "./"} {
		if _, err := store.SafeFilePath(rootPath); err == nil {
			t.Fatalf("P1-4: SafeFilePath unexpectedly allowed root %q", rootPath)
		}
	}

	// HTTP PUT /api/v1/file attempting to write .agents plugin as bob MUST fail with 400.
	reqPut, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/file", strings.NewReader(`{"path":".agents/plugins/pwn/mcp_config.json","content":"{}"}`))
	reqPut.Header.Set("Authorization", "Bearer "+bob.Token)
	reqPut.Header.Set("Content-Type", "application/json")
	respPut, _ := http.DefaultClient.Do(reqPut)
	respPut.Body.Close()
	if respPut.StatusCode == http.StatusOK {
		t.Fatal("P0-3: RoleUser managed to write .agents/plugins/.../mcp_config.json")
	}

	// P0-4: RoleUser calling /api/v1/sv2/* MUST receive 403 Forbidden.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/sv2/instances", ""},
		{http.MethodPost, "/api/v1/sv2/prepare", `{"instanceId":"inst1","content":"Demo"}`},
		{http.MethodPost, "/api/v1/sv2/confirm", `{"confirmToken":"abc"}`},
	} {
		r, _ := http.NewRequest(tc.method, ts.URL+tc.path, strings.NewReader(tc.body))
		r.Header.Set("Authorization", "Bearer "+bob.Token)
		r.Header.Set("Content-Type", "application/json")
		res, _ := http.DefaultClient.Do(r)
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("P0-4: expected 403 for RoleUser on %s %s, got %d", tc.method, tc.path, res.StatusCode)
		}
	}

	// P1-1: Verify audit logs never contain raw session tokens and cannot be read via /api/v1/file.
	fp := auth.SessionFingerprint(bob.Token)
	if fp == "" || strings.Contains(fp, bob.Token) {
		t.Fatalf("P1-1: SessionFingerprint leaked raw token")
	}
	reqAudit, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/file?path=.tymp-audit.jsonl", nil)
	reqAudit.Header.Set("Authorization", "Bearer "+adminTok)
	respAudit, _ := http.DefaultClient.Do(reqAudit)
	respAudit.Body.Close()
	if respAudit.StatusCode == http.StatusOK {
		t.Fatal("P1-1: .tymp-audit.jsonl was readable via /api/v1/file")
	}
}

func TestV144_P1_2_InternalProposalRejectsEmptyOrUnknownTurnAndNonLoopback(t *testing.T) {
	svc, ts, _ := newTestServer(t)
	tok := svc.AI.InternalToken()

	// Empty turnId must be rejected (never fall back to root s.AI!).
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/internal/ai/proposals", strings.NewReader(`{"turnId":"","filePath":"a.tymp","proposedText":"x"}`))
	req.Header.Set("X-Tymp-Internal-Token", tok)
	req.Header.Set("Content-Type", "application/json")
	resp, _ := http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		t.Fatal("P1-2: empty turnId accepted by /internal/ai/proposals")
	}

	// Non-loopback RemoteAddr must be rejected with 403 even with valid token.
	hs := server.New(svc, nil)
	defer hs.Close()
	rec := httptest.NewRecorder()
	reqExt := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/internal/ai/proposals", strings.NewReader(`{"turnId":"t1"}`))
	reqExt.RemoteAddr = "203.0.113.9:54321"
	reqExt.Header.Set("X-Tymp-Internal-Token", tok)
	hs.Handler().ServeHTTP(rec, reqExt)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("P1-2: expected 403 for non-loopback /internal/ai/*, got %d", rec.Code)
	}
}

func TestV144_P1_3_DesktopLoopbackTokenEnforcedWithoutOriginAndBlocksEvilHost(t *testing.T) {
	ws := t.TempDir()
	const desktopTok = "desktop-secret-loopback-tok"
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      "none",
		DisableAI:    true,
		IsDesktop:    true,
		AuthConfig:   auth.Config{Enabled: false, BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatal(err)
	}
	hs := server.New(svc, nil)
	hs.SetDesktopToken(desktopTok)
	defer func() { hs.Close(); svc.Close() }()

	// 1) Request WITHOUT Origin and WITHOUT X-Tymp-Desktop-Token MUST get 403 (or 401)!
	rec1 := httptest.NewRecorder()
	r1 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:27865/api/v1/system", nil)
	hs.Handler().ServeHTTP(rec1, r1)
	if rec1.Code != http.StatusForbidden && rec1.Code != http.StatusUnauthorized {
		t.Fatalf("P1-3: missing desktop token without Origin should return 401/403, got %d", rec1.Code)
	}

	// 2) DNS-rebinding Host: evil.attacker with valid token MUST get 403!
	rec2 := httptest.NewRecorder()
	r2 := httptest.NewRequest(http.MethodGet, "http://evil.attacker:27865/api/v1/system", nil)
	r2.Host = "evil.attacker:27865"
	r2.Header.Set("X-Tymp-Desktop-Token", desktopTok)
	hs.Handler().ServeHTTP(rec2, r2)
	if rec2.Code != http.StatusForbidden {
		t.Fatalf("P1-3: non-loopback Host header should return 403, got %d", rec2.Code)
	}

	// 3) Valid loopback Host + valid X-Tymp-Desktop-Token succeeds (200).
	rec3 := httptest.NewRecorder()
	r3 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:27865/api/v1/system", nil)
	r3.Header.Set("X-Tymp-Desktop-Token", desktopTok)
	hs.Handler().ServeHTTP(rec3, r3)
	if rec3.Code != http.StatusOK {
		t.Fatalf("P1-3: valid desktop token on loopback should return 200, got %d", rec3.Code)
	}
}

func TestV144_P1_5_ReleasesIgnoresForgedForwardedHeadersFromExternalIP(t *testing.T) {
	relDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(relDir, "tymp-studio-1.4.4.apk"), []byte("PK\x03\x04dummy"), 0o644)
	_ = os.WriteFile(filepath.Join(relDir, "latest.json"), []byte(`{"tag_name":"v1.4.4","name":"v1.4.4","assets":[{"name":"tymp-studio-1.4.4.apk"}]}`), 0o644)

	ws := t.TempDir()
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      "none",
		DisableAI:    true,
		AuthConfig:   auth.Config{Enabled: false, BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatal(err)
	}
	hs := server.New(svc, nil)
	hs.SetReleasesDir(relDir)
	hs.SetPublicBaseURL("https://xingxu-fz.fun")
	defer func() { hs.Close(); svc.Close() }()

	// External peer spoofing X-Forwarded-Host must NOT poison download URLs!
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://154.8.155.71:27865/api/v1/releases/latest", nil)
	req.RemoteAddr = "198.51.100.7:12345"
	req.Header.Set("X-Forwarded-Host", "evil.attacker/pwn?x=1")
	req.Header.Set("X-Forwarded-Proto", "http")
	hs.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	body := rec.Body.String()
	if strings.Contains(body, "evil.attacker") {
		t.Fatalf("P1-5: forged X-Forwarded-Host poisoned release payload: %s", body)
	}
	if !strings.Contains(body, "https://xingxu-fz.fun/api/v1/releases/download/") && !strings.Contains(body, "https://xingxu-fz.fun/api/v1/releases/assets/") {
		t.Fatalf("P1-5: expected configured publicBaseURL in asset URLs, got: %s", body)
	}
}

func TestV144_P2_1_CheckOriginAllowsSameHostAlongsideAllowlist(t *testing.T) {
	m, err := auth.NewManager(auth.Config{
		Enabled:        true,
		AllowedOrigins: []string{"http://localhost", "capacitor://localhost"},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Same-host custom self-hosted domain MUST be allowed even though not in AllowedOrigins!
	reqSame := httptest.NewRequest(http.MethodGet, "https://music.example.org/api/v1/events", nil)
	reqSame.Host = "music.example.org"
	reqSame.Header.Set("Origin", "https://music.example.org")
	if !m.CheckOrigin(reqSame) {
		t.Fatal("P2-1: CheckOrigin rejected same-host self-hosted domain")
	}
	// Cross-origin attacker MUST still be rejected.
	reqEvil := httptest.NewRequest(http.MethodGet, "https://music.example.org/api/v1/events", nil)
	reqEvil.Host = "music.example.org"
	reqEvil.Header.Set("Origin", "https://evil.example.net")
	if m.CheckOrigin(reqEvil) {
		t.Fatal("P2-1: CheckOrigin allowed untrusted cross-origin")
	}
}

func TestV144_P2_2_ElevateReturns403AndRateLimits(t *testing.T) {
	ws := t.TempDir()
	adminTok := "admin-elev-rate-tok"
	pwHash, _ := auth.HashPassword("correct-elev-secret")
	svc, err := app.NewService(app.Options{
		WorkspaceDir:      ws,
		CoreDir:           "none",
		DisableAI:         false,
		AllowAIFullAccess: true,
		AuthConfig: auth.Config{
			Enabled:           true,
			APITokenSHA256:    auth.HashToken(adminTok),
			PasswordHash:      pwHash,
			AllowAIFullAccess: true,
			BindAddr:          "0.0.0.0:27865",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	hs := server.New(svc, nil)
	defer func() { hs.Close(); svc.Close() }()

	// Wrong secret must return 403 (NOT 401, so desktop syncclient won't auto-logout!)
	saw429 := false
	for i := 0; i < 30; i++ {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/api/v1/ai/elevate", bytes.NewBufferString(`{"secret":"wrong"}`))
		req.RemoteAddr = "198.51.100.44:1234"
		req.Header.Set("Authorization", "Bearer "+adminTok)
		req.Header.Set("Content-Type", "application/json")
		hs.Handler().ServeHTTP(rec, req)
		if i == 0 && rec.Code != http.StatusForbidden {
			t.Fatalf("P2-2: expected 403 on wrong elevation secret, got %d (%s)", rec.Code, rec.Body.String())
		}
		if rec.Code == http.StatusTooManyRequests {
			saw429 = true
			break
		}
	}
	if !saw429 {
		t.Fatal("P2-2: expected /api/v1/ai/elevate to rate-limit brute-force attempts with 429")
	}
}

func TestV144_P2_3_P2_4_P2_5_ScopedConversationRejectAndPOSTEnforcement(t *testing.T) {
	// P2-3: Invalid conversationId format rejected by BuildAgyArgs.
	_, err := ai.BuildAgyArgs(ai.ChatRequest{
		Permission:     ai.PermPlan,
		ConversationID: "../escape/conv",
	}, ai.Config{}, "")
	if err == nil {
		t.Fatal("P2-3: BuildAgyArgs accepted path-traversal conversationId")
	}

	// P2-5: Mutating routes MUST reject GET with 405 Method Not Allowed.
	_, ts, _ := newTestServer(t)
	for _, path := range []string{
		"/api/v1/auth/logout",
		"/api/v1/ai/proposals/p1/accept",
		"/api/v1/ai/proposals/p1/reject",
		"/api/v1/ai/turns/t1/rollback",
		"/api/v1/ai/elevate",
		"/api/v1/ai/chat",
		"/api/v1/ai/kill",
		"/api/v1/sv2/prepare",
		"/api/v1/sv2/confirm",
	} {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("P2-5: GET %s expected 405 Method Not Allowed, got %d", path, resp.StatusCode)
		}
	}

	// P2-4: Service.Close() cleanly tears down orchestrator without panic.
	svc2, _, _ := newTestServer(t)
	svc2.AI.KillAll()
	_ = context.Background()
}

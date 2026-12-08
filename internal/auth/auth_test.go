package auth_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"tymp-studio/internal/auth"
)

func TestPasswordAndStartupGuards(t *testing.T) {
	h, err := auth.HashPassword("s3cr3t-pass!")
	if err != nil {
		t.Fatal(err)
	}
	if !auth.VerifyPassword("s3cr3t-pass!", h) {
		t.Fatal("valid password rejected")
	}
	if auth.VerifyPassword("wrong", h) {
		t.Fatal("wrong password accepted")
	}

	// Non-loopback without auth must be rejected
	if _, err := auth.NewManager(auth.Config{BindAddr: ":8080", Enabled: false}); err == nil {
		t.Fatal("expected non-loopback unauthenticated bind error")
	}
	// Non-loopback + unsafe-no-auth + full-access must be rejected
	if _, err := auth.NewManager(auth.Config{
		BindAddr: "0.0.0.0:8080", Enabled: false, UnsafeNoAuth: true, AllowAIFullAccess: true,
	}); err == nil {
		t.Fatal("expected unsafe full-access error")
	}

	mgr, err := auth.NewManager(auth.Config{
		BindAddr: ":8080", Enabled: true, PasswordHash: h, AllowAIFullAccess: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.Login("10.0.0.1", "s3cr3t-pass!")
	if err != nil {
		t.Fatalf("login failed: %v", err)
	}
	if ok, _ := mgr.IsElevated(sess.ID); ok {
		t.Fatal("session should not start elevated")
	}
	if _, err := mgr.Elevate(sess.ID, "wrong", 10*time.Minute); err == nil {
		t.Fatal("wrong secret should not elevate")
	}
	if _, err := mgr.Elevate(sess.ID, "s3cr3t-pass!", 10*time.Minute); err != nil {
		t.Fatalf("elevate failed: %v", err)
	}
	if ok, _ := mgr.IsElevated(sess.ID); !ok {
		t.Fatal("session should be elevated")
	}
	// Rate limiter triggers on 6th rapid login attempt from same IP
	gotRL := false
	for i := 0; i < 8; i++ {
		if _, err := mgr.Login("10.0.0.2", "bad"); err == auth.ErrRateLimited {
			gotRL = true
			break
		}
	}
	if !gotRL {
		t.Fatal("expected rate limit error after burst")
	}
}

func TestRememberMeSlidingRenewalAndNoElevationPersistence(t *testing.T) {
	dir := t.TempDir()
	sessFile := filepath.Join(dir, ".tymp-sessions.json")
	h, err := auth.HashPassword("admin-secret-pass!")
	if err != nil {
		t.Fatal(err)
	}
	mgr, err := auth.NewManager(auth.Config{
		BindAddr:          ":27865",
		Enabled:           true,
		PasswordHash:      h,
		AllowAIFullAccess: true,
		SessionsFilePath:  sessFile,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Verify ResolveSessionTTL semantics (true => 30d persisted, false => 24h ephemeral, nil => legacy)
	bTrue, bFalse := true, false
	if ttl, persist, rem := auth.ResolveSessionTTL(true, &bTrue); ttl != auth.RememberSessTTL || !persist || !rem {
		t.Fatalf("unexpected true TTL: ttl=%v persist=%v rem=%v", ttl, persist, rem)
	}
	if ttl, persist, rem := auth.ResolveSessionTTL(true, &bFalse); ttl != auth.DefaultSessTTL || persist || rem {
		t.Fatalf("unexpected false TTL: ttl=%v persist=%v rem=%v", ttl, persist, rem)
	}
	if ttl, persist, rem := auth.ResolveSessionTTL(true, nil); ttl != auth.DefaultMobileSessTTL || persist || rem {
		t.Fatalf("unexpected legacy mobile TTL: ttl=%v persist=%v rem=%v", ttl, persist, rem)
	}
	if ttl, persist, rem := auth.ResolveSessionTTL(false, nil); ttl != auth.DefaultSessTTL || persist || rem {
		t.Fatalf("unexpected legacy cookie TTL: ttl=%v persist=%v rem=%v", ttl, persist, rem)
	}

	// Admin logs in with rememberMe=true and elevates to Tier 4
	sess, err := mgr.LoginWithOptions("10.1.0.1", "admin-secret-pass!", auth.RememberSessTTL, true)
	if err != nil {
		t.Fatalf("remember login failed: %v", err)
	}
	if _, err := mgr.Elevate(sess.ID, "admin-secret-pass!", 30*time.Minute); err != nil {
		t.Fatalf("elevate failed: %v", err)
	}
	rawBytes, err := os.ReadFile(sessFile)
	if err != nil {
		t.Fatalf("expected persisted sessions file: %v", err)
	}
	if strings.Contains(string(rawBytes), sess.ID) {
		t.Fatal("raw session token must NEVER be written to .tymp-sessions.json")
	}
	tokHash := auth.HashToken(sess.ID)
	if !strings.Contains(string(rawBytes), tokHash) {
		t.Fatal("expected SHA-256 token hash in .tymp-sessions.json")
	}

	// Rewind expiresAt in .tymp-sessions.json to 10 days from now (< 15d renewal threshold)
	var payload struct {
		Version  int                       `json:"version"`
		Sessions map[string]map[string]any `json:"sessions"`
	}
	if err := json.Unmarshal(rawBytes, &payload); err != nil {
		t.Fatal(err)
	}
	nearExp := time.Now().Add(10 * 24 * time.Hour).UTC().Format(time.RFC3339)
	payload.Sessions[tokHash]["expiresAt"] = nearExp
	rewritten, _ := json.MarshalIndent(payload, "", "  ")
	if err := os.WriteFile(sessFile, rewritten, 0o600); err != nil {
		t.Fatal(err)
	}

	// Simulate full server restart with a brand-new Manager reading the same .tymp-sessions.json
	mgr2, err := auth.NewManager(auth.Config{
		BindAddr:          ":27865",
		Enabled:           true,
		PasswordHash:      h,
		AllowAIFullAccess: true,
		SessionsFilePath:  sessFile,
	})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/status", nil)
	req.Header.Set("Authorization", "Bearer "+sess.ID)
	hydrated, ok := mgr2.AuthenticateRequest(req)
	if !ok || hydrated == nil || !hydrated.RememberMe {
		t.Fatalf("expected remembered session to hydrate after restart, ok=%v sess=%+v", ok, hydrated)
	}
	remDur := time.Until(hydrated.ExpiresAt)
	if remDur < 29*24*time.Hour || remDur > 31*24*time.Hour {
		t.Fatalf("expected sliding renewal back to ~30d, got remaining=%v", remDur)
	}
	// Tier 4 elevation MUST NOT survive restart
	if elev, _ := mgr2.IsElevated(sess.ID); elev {
		t.Fatal("Tier 4 elevation must NOT persist across server restart")
	}

	// Logout removes persisted hash so a 3rd restart rejects the token
	mgr2.Logout(sess.ID)
	mgr3, err := auth.NewManager(auth.Config{
		BindAddr:          ":27865",
		Enabled:           true,
		PasswordHash:      h,
		AllowAIFullAccess: true,
		SessionsFilePath:  sessFile,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := mgr3.AuthenticateRequest(req); ok {
		t.Fatal("logged-out remembered session must stay revoked after restart")
	}
}

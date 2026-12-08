package auth_test

import (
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

package app_test

import (
	"testing"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
)

func TestV154_HeadlessDisablesServerSVSByDefault(t *testing.T) {
	// Headless server without --svs-dir must NOT start server-side SVS (client-side architecture)
	svcHeadless, err := app.NewService(app.Options{
		WorkspaceDir: t.TempDir(),
		CoreDir:      "none",
		IsDesktop:    false,
		AuthConfig:   auth.Config{Enabled: false, BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatalf("headless NewService failed: %v", err)
	}
	defer svcHeadless.Close()
	if svcHeadless.SVS != nil {
		t.Fatalf("expected headless server without --svs-dir to have SVS == nil")
	}

	// Explicit --svs-dir remains supported for backward compatibility
	svcOptIn, err := app.NewService(app.Options{
		WorkspaceDir: t.TempDir(),
		CoreDir:      "none",
		IsDesktop:    false,
		SVSDir:       t.TempDir(),
		AuthConfig:   auth.Config{Enabled: false, BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatalf("opt-in headless NewService failed: %v", err)
	}
	defer svcOptIn.Close()
	if svcOptIn.SVS == nil {
		t.Fatalf("expected explicit SVSDir to initialize SVS manager")
	}

	// Desktop client always initializes local client-side SVS
	svcDesktop, err := app.NewService(app.Options{
		WorkspaceDir: t.TempDir(),
		CoreDir:      "none",
		IsDesktop:    true,
		SVSDir:       t.TempDir(),
		AuthConfig:   auth.Config{Enabled: false, BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatalf("desktop NewService failed: %v", err)
	}
	defer svcDesktop.Close()
	if svcDesktop.SVS == nil {
		t.Fatalf("expected desktop client to initialize local SVS manager")
	}
}

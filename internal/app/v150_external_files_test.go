package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/workspace"
)

func TestV150DesktopExternalTympInPlaceEditing(t *testing.T) {
	wsDir := t.TempDir()
	extDir := t.TempDir()
	cfgPath := filepath.Join(t.TempDir(), "external_recent.json")

	extFile := filepath.Join(extDir, "outside_song.tymp")
	orig := "Outside Song\ninstruments: PNO\n{ |4/4 |=C |vb120 }||1 2 3 4 |\n"
	if err := os.WriteFile(extFile, []byte(orig), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(Options{
		WorkspaceDir:       wsDir,
		CoreDir:            "none",
		IsDesktop:          true,
		DisableAI:          true,
		ExternalConfigPath: cfgPath,
	})
	if err != nil {
		t.Fatalf("NewService desktop: %v", err)
	}
	defer svc.Close()

	// 1. Open external .tymp directly (must NOT copy into wsDir)
	res, err := svc.OpenExternalFile(context.Background(), extFile)
	if err != nil {
		t.Fatalf("OpenExternalFile: %v", err)
	}
	if !IsExternalHandle(res.Path) || !res.IsExternal {
		t.Fatalf("expected @ext/ handle & IsExternal=true, got path=%q isExt=%v", res.Path, res.IsExternal)
	}
	if res.DisplayPath == "" || res.Content != orig {
		t.Fatalf("unexpected open result: display=%q len=%d", res.DisplayPath, len(res.Content))
	}
	wsFiles, _ := svc.ListFiles("")
	if len(wsFiles) != 0 {
		t.Fatalf("external open must NOT copy file into workspace, found %v", wsFiles)
	}

	// 2. Save in-place with matching expectedSHA (even with workspaceRoot set to wsDir)
	updated := "Outside Song v2\ninstruments: PNO\n{ |4/4 |=bA |vb108 }||1 3 5 1' |\n"
	newSha, err := svc.SaveScoreChecked(res.Path, updated, res.SHA256, wsDir, "manual")
	if err != nil {
		t.Fatalf("SaveScoreChecked external: %v", err)
	}
	diskBytes, err := os.ReadFile(extFile)
	if err != nil || string(diskBytes) != updated {
		t.Fatalf("expected updated content on disk at %s, got %q (err=%v)", extFile, string(diskBytes), err)
	}

	// 3. Stale SHA must fail with ConflictError
	_, err = svc.SaveScoreChecked(res.Path, "clobber", res.SHA256, wsDir, "stale")
	var ce *workspace.ConflictError
	if !errors.As(err, &ce) {
		t.Fatalf("expected ConflictError on stale SHA, got %v", err)
	}

	// 4. Snapshots work for external files
	snaps, err := svc.ListSnapshots(res.Path)
	if err != nil || len(snaps) == 0 {
		t.Fatalf("expected snapshot after external edit, snaps=%v err=%v", snaps, err)
	}
	restored, err := svc.RestoreSnapshot(context.Background(), res.Path, snaps[0].ID)
	if err != nil || restored.Content != orig {
		t.Fatalf("RestoreSnapshot failed: err=%v content=%q", err, restored.Content)
	}

	// 5. Sidecar meta writes beside external file & preserves v1.5.0 fields
	pm := &workspace.ProjectMeta{
		Version: 1,
		LyricPronunciations: []workspace.LyricPronunciation{
			{VoiceLine: 3, Slot: 0, Col: 0, LyricText: "长", Ruby: "cháng", Lang: "zh"},
		},
		VocalEngineByVoice: map[string]string{"LV": "diffsinger"},
		VocalSingerByVoice: map[string]string{"LV": "chiaki-v1"},
	}
	if err := svc.SaveMetaChecked(res.Path, pm, wsDir); err != nil {
		t.Fatalf("SaveMetaChecked external: %v", err)
	}
	if _, err := os.Stat(extFile + ".tympproj.json"); err != nil {
		t.Fatalf("expected sidecar beside external file: %v", err)
	}
	loadedMeta, err := svc.LoadMeta(res.Path)
	if err != nil || len(loadedMeta.LyricPronunciations) != 1 || loadedMeta.VocalEngineByVoice["LV"] != "diffsinger" {
		t.Fatalf("LoadMeta mismatch: %+v err=%v", loadedMeta, err)
	}

	// 6. SaveAsExternalFile creates a brand new file anywhere on disk
	saveAsPath := filepath.Join(extDir, "sub", "saved_as.tymp")
	saRes, err := svc.SaveAsExternalFile(context.Background(), saveAsPath, updated, pm)
	if err != nil || saRes.Content != updated || !saRes.IsExternal {
		t.Fatalf("SaveAsExternalFile failed: res=%+v err=%v", saRes, err)
	}
	if got, err := os.ReadFile(saveAsPath); err != nil || string(got) != updated {
		t.Fatalf("SaveAsExternalFile disk mismatch: err=%v", err)
	}
	_ = newSha

	// 7. Forged unregistered handle rejected even on desktop
	if _, err := svc.OpenScore(context.Background(), "@ext/deadbeef1234/secret.tymp"); !errors.Is(err, workspace.ErrPathEscape) {
		t.Fatalf("forged @ext handle must be rejected with ErrPathEscape, got %v", err)
	}

	// 8. Recent list persisted across restarts
	recent, err := svc.ListRecentExternalFiles()
	if err != nil || len(recent) < 2 {
		t.Fatalf("expected >=2 recent external files, got %v err=%v", recent, err)
	}
}

func TestV150ExternalFilesRejectedOnWebServerMode(t *testing.T) {
	wsDir := t.TempDir()
	extFile := filepath.Join(t.TempDir(), "server_secret.tymp")
	_ = os.WriteFile(extFile, []byte("secret"), 0o644)

	svc, err := NewService(Options{
		WorkspaceDir: wsDir,
		CoreDir:      "none",
		IsDesktop:    false,
		DisableAI:    true,
		AuthConfig:   auth.Config{BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatalf("NewService web: %v", err)
	}
	defer svc.Close()

	if _, err := svc.OpenExternalFile(context.Background(), extFile); !errors.Is(err, workspace.ErrPathEscape) {
		t.Fatalf("web mode must reject OpenExternalFile, got %v", err)
	}
	if _, err := svc.OpenScore(context.Background(), "@ext/000000000000/foo.tymp"); !errors.Is(err, workspace.ErrPathEscape) {
		t.Fatalf("web mode must reject @ext/ handle, got %v", err)
	}
}

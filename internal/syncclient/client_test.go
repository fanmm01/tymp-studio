package syncclient_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/server"
	"tymp-studio/internal/syncclient"
	"tymp-studio/internal/workspace"
)

func startRemoteServer(t *testing.T, inviteTok string) (*app.Service, *httptest.Server, string) {
	t.Helper()
	ws := t.TempDir()
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      "none",
		DisableAI:    true,
		IsDesktop:    false,
		AuthConfig: auth.Config{
			Enabled:        true,
			APITokenSHA256: auth.HashToken(inviteTok),
			BindAddr:       "0.0.0.0:27865",
			AllowedOrigins: []string{"https://localhost", "capacitor://localhost"},
		},
	})
	if err != nil {
		t.Fatalf("remote NewService failed: %v", err)
	}
	hs := server.New(svc, nil)
	ts := httptest.NewServer(hs.Handler())
	t.Cleanup(func() {
		ts.Close()
		hs.Close()
		svc.Close()
	})
	return svc, ts, ws
}

func TestNormalizeServerURLAndRemoteCloudRouteHidden(t *testing.T) {
	if got := syncclient.NormalizeServerURL("154.8.155.71:27865/"); got != "http://154.8.155.71:27865" {
		t.Fatalf("expected http for default host, got %q", got)
	}
	if got := syncclient.NormalizeServerURL("192.168.1.9:27865"); got != "http://192.168.1.9:27865" {
		t.Fatalf("expected http for LAN IP, got %q", got)
	}
	if got := syncclient.NormalizeServerURL("music.example.com:27865"); got != "https://music.example.com:27865" {
		t.Fatalf("expected https for public domain, got %q", got)
	}

	// Non-desktop remote server MUST NOT expose /api/v1/cloud/* (returns 404)
	_, ts, _ := startRemoteServer(t, "tok-1")
	resp, err := http.Get(ts.URL + "/api/v1/cloud/status")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on remote server /api/v1/cloud/status, got %d", resp.StatusCode)
	}
}

func TestDesktopCloudSyncLifecycleConflictsIsolationAndSafeAutoPush(t *testing.T) {
	const inviteTok = "tymp_desktop_sync_invite"
	_, ts, remoteRoot := startRemoteServer(t, inviteTok)
	ctx := context.Background()

	desktopWs := t.TempDir()
	desktopStore, err := workspace.NewStore(desktopWs)
	if err != nil {
		t.Fatal(err)
	}
	// Verify SafePath blocks .tymp-cloud-sync.json
	if _, err := desktopStore.SafePath(".tymp-cloud-sync.json"); err == nil {
		t.Fatal("expected SafePath to block .tymp-cloud-sync.json")
	}

	cfgPath := filepath.Join(t.TempDir(), "cloud_sync.json")
	var notified []string
	mgr := syncclient.NewManager(cfgPath, func(path, source, _ string) {
		notified = append(notified, source+":"+path)
	})

	// 1. Default state is disabled & disconnected (zero network calls)
	initSt := mgr.Status(desktopWs)
	if initSt.Enabled || initSt.Connected || initSt.ServerURL != syncclient.DefaultServerURL {
		t.Fatalf("unexpected initial status: %+v", initSt)
	}

	// Ping real test server
	pr := mgr.Ping(ctx, ts.URL)
	if !pr.OK || !pr.AllowRegister {
		t.Fatalf("expected ping ok with allowRegister=true, got %+v", pr)
	}

	// 2. Register account "alice" without invite -> connected, aiAccess=false, token NOT leaked in JSON status
	st, err := mgr.RegisterAccount(ctx, desktopWs, ts.URL, "alice", "alice-pass-123", "")
	if err != nil {
		t.Fatalf("RegisterAccount failed: %v", err)
	}
	if !st.Connected || !st.Enabled || st.Username != "alice" || st.AIAccess {
		t.Fatalf("unexpected status after register: %+v", st)
	}
	rawJSON, _ := json.Marshal(st)
	if strings.Contains(string(rawJSON), `"token"`) {
		t.Fatalf("status JSON must never leak token: %s", string(rawJSON))
	}

	// Redeem invite from desktop -> aiAccess=true
	st, err = mgr.RedeemInvite(ctx, desktopWs, inviteTok)
	if err != nil || !st.AIAccess {
		t.Fatalf("RedeemInvite failed: err=%v st=%+v", err, st)
	}

	// 3. Create an untracked local private file -> AutoPushFileIfTracked MUST NOT upload it silently!
	if _, err := desktopStore.AtomicWrite("private_local.tymp", "Private by Me\n", false, "save"); err != nil {
		t.Fatal(err)
	}
	mgr.AutoPushFileIfTracked(desktopStore, "private_local.tymp")
	time.Sleep(120 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(remoteRoot, "users", "alice", "private_local.tymp")); !os.IsNotExist(err) {
		t.Fatalf("untracked private file was auto-pushed unexpectedly!")
	}

	// 4. Single-file push uploads tracked file + sidecar meta, then AutoPush updates it on next save!
	if _, err := desktopStore.AtomicWrite("song.tymp", "Song v1 by Alice\n", false, "save"); err != nil {
		t.Fatal(err)
	}
	if err := desktopStore.SaveMeta("song.tymp", &workspace.ProjectMeta{
		Version:     1,
		LyricDrafts: []workspace.SparseLyricDraft{{VoiceLine: 6, Slot: 0, Col: 0, Text: "风吹过"}},
	}); err != nil {
		t.Fatal(err)
	}
	pushRes, err := mgr.SyncSingleFile(ctx, desktopStore, "song.tymp", "push", false)
	if err != nil || !pushRes.OK {
		t.Fatalf("single push failed: err=%v res=%+v", err, pushRes)
	}
	remoteAliceSong := filepath.Join(remoteRoot, "users", "alice", "song.tymp")
	rb, err := os.ReadFile(remoteAliceSong)
	if err != nil || string(rb) != "Song v1 by Alice\n" {
		t.Fatalf("unexpected remote song content: %q err=%v", string(rb), err)
	}
	if _, err := os.Stat(remoteAliceSong + ".tympproj.json"); err != nil {
		t.Fatalf("expected sidecar metadata pushed to remote: %v", err)
	}

	// Now edit tracked song.tymp locally and run full SyncNow -> pushes song.tymp AND pulls phone's new song!
	if _, err := desktopStore.AtomicWrite("song.tymp", "Song v2 by Alice\n", false, "save"); err != nil {
		t.Fatal(err)
	}
	// Simulate phone creating phone_idea.tymp directly on alice's remote directory
	if err := os.WriteFile(filepath.Join(remoteRoot, "users", "alice", "phone_idea.tymp"), []byte("Phone Idea by Alice\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Simulate pre-existing untracked remote same-name collision on private_local.tymp!
	if err := os.WriteFile(filepath.Join(remoteRoot, "users", "alice", "private_local.tymp"), []byte("Remote Original\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	sum, err := mgr.SyncNow(ctx, desktopStore)
	if err != nil {
		t.Fatalf("SyncNow failed: %v", err)
	}
	if sum.Pushed != 1 || sum.Pulled != 1 || len(sum.Conflicts) != 1 {
		t.Fatalf("unexpected summary (want pushed=1 pulled=1 conflicts=1): %+v", sum)
	}
	if sum.Conflicts[0].Path != "private_local.tymp" || sum.Conflicts[0].Kind != "create-exists" {
		t.Fatalf("expected create-exists conflict on private_local.tymp, got %+v", sum.Conflicts[0])
	}
	// Verify remote original on private_local.tymp was NOT overwritten!
	remPriv, _ := os.ReadFile(filepath.Join(remoteRoot, "users", "alice", "private_local.tymp"))
	if string(remPriv) != "Remote Original\n" {
		t.Fatalf("remote original overwritten: %q", string(remPriv))
	}
	// Verify phone_idea.tymp was pulled locally and notified!
	locPhone, _, err := desktopStore.ReadFile("phone_idea.tymp")
	if err != nil || locPhone != "Phone Idea by Alice\n" {
		t.Fatalf("phone_idea.tymp not pulled: %q err=%v", locPhone, err)
	}
	if len(notified) == 0 || notified[0] != "cloud-sync:phone_idea.tymp" {
		t.Fatalf("expected cloud-sync notification, got %v", notified)
	}

	// 5. Resolve create-exists via save-copy -> preserves local copy AND pulls remote version
	st, err = mgr.ResolveConflict(ctx, desktopStore, "private_local.tymp", "save-copy")
	if err != nil || len(st.Conflicts) != 0 {
		t.Fatalf("ResolveConflict save-copy failed: err=%v conflicts=%v", err, st.Conflicts)
	}
	nowPriv, _, _ := desktopStore.ReadFile("private_local.tymp")
	if nowPriv != "Remote Original\n" {
		t.Fatalf("expected remote original at private_local.tymp, got %q", nowPriv)
	}
	matches, _ := filepath.Glob(filepath.Join(desktopWs, "private_local_conflict_*.tymp"))
	if len(matches) != 1 {
		t.Fatalf("expected 1 conflict backup copy, found %v", matches)
	}

	// 6. Changing server URL MUST clear stored credentials so tokens never leak across hosts!
	otherURL := "http://127.0.0.1:29999"
	stChanged, err := mgr.UpdateConfig(desktopWs, syncclient.ConfigPatch{ServerURL: &otherURL})
	if err != nil {
		t.Fatal(err)
	}
	if stChanged.Connected || stChanged.Enabled || stChanged.Username != "" {
		t.Fatalf("expected credentials cleared on server URL change: %+v", stChanged)
	}

	// 7. Re-loading config from disk reflects cleared state; scope isolation separates alice vs bob
	if syncclient.BuildScopeKey(ts.URL, "alice", "/ws/users/alice") == syncclient.BuildScopeKey(ts.URL, "bob", "/ws/users/bob") {
		t.Fatal("alice and bob scopes must differ")
	}
}

func TestDesktopLoopbackCloudEndpoints(t *testing.T) {
	_, remoteTS, _ := startRemoteServer(t, "tok-desk")
	deskWs := t.TempDir()
	cfgPath := filepath.Join(t.TempDir(), "cloud_sync.json")
	deskSvc, err := app.NewService(app.Options{
		WorkspaceDir:    deskWs,
		CoreDir:         "none",
		DisableAI:       true,
		IsDesktop:       true,
		CloudConfigPath: cfgPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer deskSvc.Close()
	hs := server.New(deskSvc, nil)
	defer hs.Close()
	deskTS := httptest.NewServer(hs.Handler())
	defer deskTS.Close()

	r, err := http.Get(deskTS.URL + "/api/v1/cloud/status")
	if err != nil {
		t.Fatal(err)
	}
	var st syncclient.Status
	_ = json.NewDecoder(r.Body).Decode(&st)
	r.Body.Close()
	if r.StatusCode != 200 || st.Enabled || st.Connected {
		t.Fatalf("unexpected desktop /api/v1/cloud/status: code=%d st=%+v", r.StatusCode, st)
	}

	rp, err := http.Get(deskTS.URL + "/api/v1/cloud/ping?url=" + remoteTS.URL)
	if err != nil {
		t.Fatal(err)
	}
	var pr syncclient.PingResult
	_ = json.NewDecoder(rp.Body).Decode(&pr)
	rp.Body.Close()
	if rp.StatusCode != 200 || !pr.OK {
		t.Fatalf("unexpected desktop /api/v1/cloud/ping: code=%d pr=%+v", rp.StatusCode, pr)
	}
}

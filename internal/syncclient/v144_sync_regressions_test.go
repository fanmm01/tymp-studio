package syncclient_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"tymp-studio/internal/syncclient"
	"tymp-studio/internal/workspace"
)

func TestV144_P1_6_And_P2_5_RemoteDeleteCreatesRealSnapshotAndMirrorBaselinePrevents409(t *testing.T) {
	const inviteTok = "tymp_v144_sync_invite"
	_, ts, remoteRoot := startRemoteServer(t, inviteTok)
	ctx := context.Background()

	desktopWs := t.TempDir()
	desktopStore, err := workspace.NewStore(desktopWs)
	if err != nil {
		t.Fatal(err)
	}

	cfgPath := filepath.Join(t.TempDir(), "cloud_sync.json")
	mgr := syncclient.NewManager(cfgPath, nil)

	// Register + connect user account
	if _, err := mgr.RegisterAccount(ctx, desktopWs, ts.URL, "syncuser", "SyncPass123!", inviteTok); err != nil {
		t.Fatalf("RegisterAccount failed: %v", err)
	}

	// Create local score and sync up to establish baseline
	const origScore = "SyncSnapTest\n{ |4/4 |=C |vb120 }||\n>4||1   2   3   4   |\n}||\n"
	if _, err := desktopStore.AtomicWrite("snap_me.tymp", origScore, false, "test"); err != nil {
		t.Fatal(err)
	}
	sum1, err := mgr.SyncNow(ctx, desktopStore)
	if err != nil || sum1.Pushed != 1 {
		t.Fatalf("initial SyncNow failed: sum=%+v err=%v", sum1, err)
	}

	// P2-5: RecordMirrorBaseline updates tracked sync baseline after desktop cloud AI mirror write (no 409!)
	const mirroredScore = "SyncSnapTest\n{ |4/4 |=C |vb120 }||\n>4||5   6   7   1   |\n}||\n"
	mirrorSha, err := desktopStore.AtomicWrite("snap_me.tymp", mirroredScore, true, "ai-mirror")
	if err != nil {
		t.Fatal(err)
	}
	// Also write same content to remote as cloud AI would have done
	if err := os.WriteFile(filepath.Join(remoteRoot, "users", "syncuser", "snap_me.tymp"), []byte(mirroredScore), 0o644); err != nil {
		t.Fatal(err)
	}
	mgr.RecordMirrorBaseline(desktopStore, "snap_me.tymp", mirrorSha)
	sumMirror, err := mgr.SyncNow(ctx, desktopStore)
	if err != nil || len(sumMirror.Conflicts) != 0 {
		t.Fatalf("P2-5: SyncNow after RecordMirrorBaseline caused conflict: sum=%+v err=%v", sumMirror, err)
	}

	// P1-6: Push a second score, delete it on remote, then SyncNow MUST create a real snapshot before deleting local!
	const toDelete = "DeleteMe\n{ |4/4 |=C |vb120 }||\n>4||1   1   1   1   |\n}||\n"
	if _, err := desktopStore.AtomicWrite("del_target.tymp", toDelete, false, "test"); err != nil {
		t.Fatal(err)
	}
	if sumPush, err := mgr.SyncNow(ctx, desktopStore); err != nil || sumPush.Pushed != 1 {
		t.Fatalf("push del_target failed: sum=%+v err=%v", sumPush, err)
	}

	// Remove remote copy (simulating deletion from mobile/another client)
	if err := os.Remove(filepath.Join(remoteRoot, "users", "syncuser", "del_target.tymp")); err != nil {
		t.Fatalf("remove remote del_target failed: %v", err)
	}

	sumDel, err := mgr.SyncNow(ctx, desktopStore)
	if err != nil {
		t.Fatalf("mgr SyncNow after remote delete failed: %v", err)
	}
	if sumDel.Deleted != 1 {
		t.Fatalf("P1-6: expected Deleted=1, got %+v", sumDel)
	}
	if _, err := os.Stat(filepath.Join(desktopWs, "del_target.tymp")); !os.IsNotExist(err) {
		t.Fatalf("P1-6: expected local del_target.tymp to be removed")
	}
	snaps, err := desktopStore.ListSnapshots("del_target.tymp")
	if err != nil {
		t.Fatalf("ListSnapshots failed: %v", err)
	}
	if len(snaps) == 0 {
		t.Fatal("P1-6: remote delete created ZERO snapshots before removing local file!")
	}
}

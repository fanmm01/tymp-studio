package workspace_test

import (
	"os"
	"path/filepath"
	"testing"
	"tymp-studio/internal/workspace"
)

func TestSandboxAndSnapshots(t *testing.T) {
	dir := t.TempDir()
	st, err := workspace.NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"../escape.txt", `..\..\windows\system.ini`, "/etc/passwd", `C:\Windows\win.ini`, "a/../../b"} {
		if _, err := st.SafePath(bad); err == nil {
			t.Fatalf("expected path escape error for %q", bad)
		}
	}
	if _, err := st.AtomicWrite("sub/demo.tymp", "v1\n", true, "init"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AtomicWrite("sub/demo.tymp", "v2\n", true, "edit"); err != nil {
		t.Fatal(err)
	}
	snaps, err := st.ListSnapshots("sub/demo.tymp")
	if err != nil || len(snaps) != 1 {
		t.Fatalf("expected 1 snapshot, got %d err=%v", len(snaps), err)
	}
	restored, err := st.RestoreSnapshot("sub/demo.tymp", snaps[0].ID)
	if err != nil || restored != "v1\n" {
		t.Fatalf("restore mismatch: %q err=%v", restored, err)
	}
	// Turn snapshot & rollback
	ex, err := st.CreateTurnSnapshot("turn_1", []string{"sub/demo.tymp"})
	if err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "sub", "demo.tymp"), []byte("ai-mutated\n"), 0o644)
	if err := st.RollbackTurnSnapshot("turn_1", ex); err != nil {
		t.Fatal(err)
	}
	got, _, _ := st.ReadFile("sub/demo.tymp")
	if got != "v1\n" {
		t.Fatalf("rollback expected v1, got %q", got)
	}
	// Sparse lyric draft persistence in .tympproj.json
	meta, _ := st.LoadMeta("sub/demo.tymp")
	meta.LyricDrafts = []workspace.SparseLyricDraft{{VoiceLine: 7, Slot: 4, Col: 16, Text: "风"}}
	if err := st.SaveMeta("sub/demo.tymp", meta); err != nil {
		t.Fatal(err)
	}
	meta2, _ := st.LoadMeta("sub/demo.tymp")
	if len(meta2.LyricDrafts) != 1 || meta2.LyricDrafts[0].Text != "风" {
		t.Fatalf("meta draft lost: %+v", meta2.LyricDrafts)
	}
}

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

func TestAISessionMetaPersistenceAndBounds(t *testing.T) {
	dir := t.TempDir()
	st, err := workspace.NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.AtomicWrite("song.tymp", "Demo by A\n", false, "init"); err != nil {
		t.Fatal(err)
	}

	// Build 35 sessions including older active local & cloud sessions + multi-byte Chinese text
	sessions := make([]workspace.AISessionRecord, 0, 35)
	for i := 0; i < 35; i++ {
		id := "sess_" + string(rune('A'+(i%26))) + "_" + string(rune('0'+(i/26)))
		src := "local"
		if i == 1 {
			src = "cloud"
		}
		ts := "2026-12-10T10:"
		if i < 10 {
			ts += "0" + string(rune('0'+i))
		} else {
			ts += string(rune('0'+i/10)) + string(rune('0'+i%10))
		}
		ts += ":00Z"
		sessions = append(sessions, workspace.AISessionRecord{
			ID:             id,
			Title:          "副歌配和弦方案 " + id,
			Source:         src,
			ConversationID: "conv-" + id,
			CreatedAt:      ts,
			UpdatedAt:      ts,
			LastModel:      "gemini-4-neon-xhigh",
			Messages: []workspace.AIStoredMessage{
				{
					ID:         "u-1",
					Role:       "user",
					AISource:   src,
					Permission: "host-unrestricted",
					Text:       "请配钢琴炫技伴奏",
					Timestamp:  ts,
				},
				{
					ID:         "a-1",
					Role:       "ai",
					TurnID:     "turn-1",
					AISource:   src,
					Permission: "host-unrestricted",
					Model:      "gemini-4-neon-xhigh",
					Text:       "已完成钢琴织体编配",
					Thoughts:   []string{"分析调式与和弦进行"},
					Tools:      []string{"tymp_get_score_summary", "tymp_patch_lines"},
					Artifacts: []workspace.AIArtifactRef{
						{ID: "art_1", Name: "plan.md", Title: "编曲方案", Kind: "plan", Source: src, SizeBytes: 1024, CreatedAt: ts},
					},
					Timestamp: ts,
				},
			},
		})
	}

	meta := &workspace.ProjectMeta{
		Version:                1,
		ConversationID:         "conv-" + sessions[0].ID,
		CloudConversationID:    "conv-" + sessions[1].ID,
		AISessions:             sessions,
		ActiveAISessionID:      sessions[0].ID,
		ActiveCloudAISessionID: sessions[1].ID,
	}
	if err := st.SaveMeta("song.tymp", meta); err != nil {
		t.Fatalf("SaveMeta failed: %v", err)
	}
	loaded, err := st.LoadMeta("song.tymp")
	if err != nil {
		t.Fatalf("LoadMeta failed: %v", err)
	}
	if len(loaded.AISessions) != 30 {
		t.Fatalf("expected AI sessions capped at 30, got %d", len(loaded.AISessions))
	}
	// Active local (oldest!) & active cloud (2nd oldest!) MUST be preserved during pruning
	foundLocal, foundCloud := false, false
	for _, s := range loaded.AISessions {
		if s.ID == sessions[0].ID {
			foundLocal = true
			if len(s.Messages) != 2 || s.Messages[1].Permission != "host-unrestricted" || len(s.Messages[1].Artifacts) != 1 {
				t.Fatalf("local session message fields drifted: %+v", s.Messages)
			}
		}
		if s.ID == sessions[1].ID {
			foundCloud = true
			if s.Source != "cloud" || s.ConversationID != "conv-"+sessions[1].ID {
				t.Fatalf("cloud session fields drifted: %+v", s)
			}
		}
	}
	if !foundLocal || !foundCloud {
		t.Fatalf("expected active local (%v) and cloud (%v) sessions preserved after pruning", foundLocal, foundCloud)
	}
}

func TestAutosaveSnapshotCadence(t *testing.T) {
	st, err := workspace.NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for i, reason := range []string{"new", "autosave", "autosave", "manual", "autosave"} {
		if _, err = st.AtomicWrite("auto.tymp", string(rune('a'+i)), true, reason); err != nil {
			t.Fatal(err)
		}
	}
	snaps, err := st.ListSnapshots("auto.tymp")
	if err != nil {
		t.Fatal(err)
	}
	manual := 0
	seen := map[string]bool{}
	for _, snap := range snaps {
		if snap.Reason == "manual" {
			manual++
			continue
		}
		minute := snap.ID[:13]
		if seen[minute] {
			t.Fatalf("duplicate autosave in %s", minute)
		}
		seen[minute] = true
	}
	if manual != 1 || len(seen) == 0 {
		t.Fatalf("snapshot history %v", snaps)
	}
}

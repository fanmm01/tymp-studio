package sv2

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestV144_P0_4_InstanceIDValidationAndDefaultBridgeDir(t *testing.T) {
	if DefaultBridgeDir != "" {
		t.Fatalf("P0-4: DefaultBridgeDir must be empty by default, got %q", DefaultBridgeDir)
	}
	badIDs := []string{
		"",
		".",
		"..",
		"../secret",
		"a/b",
		`a\b`,
		"../../workspace/.tymp-users",
		"inst id with space",
		"inst;rm",
		strings.Repeat("a", 65),
	}
	for _, id := range badIDs {
		if IsValidInstanceID(id) {
			t.Fatalf("P0-4: expected IsValidInstanceID(%q) == false", id)
		}
	}
	goodIDs := []string{"inst1", "SV2_Main-01", "a", strings.Repeat("Z", 64)}
	for _, id := range goodIDs {
		if !IsValidInstanceID(id) {
			t.Fatalf("P0-4: expected IsValidInstanceID(%q) == true", id)
		}
	}

	// PreparePush must reject invalid instanceId and missing heartbeat file.
	dir := t.TempDir()
	b := NewBridgeClient(dir, nil)
	if _, err := b.PreparePush(context.Background(), "", ExportOptions{}, "../escape", "demo.svp", nil); err == nil {
		t.Fatal("P0-4: expected PreparePush to reject path-traversal instanceId")
	}
	if _, err := b.PreparePush(context.Background(), "", ExportOptions{}, "ghost_inst", "demo.svp", nil); err == nil {
		t.Fatal("P0-4: expected PreparePush to reject instanceId without live heartbeat")
	}
	if _, err := os.Stat(filepath.Join(dir, "req_ghost_inst.json")); !os.IsNotExist(err) {
		t.Fatalf("P0-4: unexpected request file created for missing instance")
	}
}

func TestV144_P1_13_BuildSafeLua250NotesAndStringEscaping(t *testing.T) {
	notes := make([]PayloadNote, 250)
	for i := range notes {
		lyr := "la"
		if i == 0 {
			lyr = "line1\nline2\r\"quote\"\\slash"
		}
		notes[i] = PayloadNote{
			Onset:    int64(i) * 705600000,
			Duration: 705600000,
			Pitch:    60 + (i % 12),
			Lyrics:   lyr,
		}
	}
	plan := &PushPlan{
		InstanceID:   "inst1",
		FileGuardKey: "bad\nkey\"\\inject\r",
		TrackMappings: []TrackMapping{
			{SourceVoiceIndex: 0, SourceName: "Lead", TargetTrackIndex: 1, NoteCount: len(notes)},
		},
		payload: &Payload{
			Tracks: []PayloadTrack{
				{VoiceIndex: 0, Name: "Lead", Notes: notes},
			},
			Meters: []PayloadMeter{{Index: 0, Numerator: 4, Denominator: 4}},
			Tempos: []PayloadTempo{{Position: 0, BPM: 120}},
		},
	}

	lua := BuildSafeLua(plan)

	// P1-13(a): Must stay well under Lua's 200 local variable limit (reuse single `local n`).
	localDecls := strings.Count(lua, "local ")
	if localDecls > 20 {
		t.Fatalf("P1-13: too many local declarations (%d) for 250 notes; Lua 200-local limit would overflow", localDecls)
	}
	if strings.Contains(lua, "local n0") || strings.Contains(lua, "local n195") {
		t.Fatalf("P1-13: expected single reused `local n`, found per-note locals")
	}
	if !strings.Contains(lua, "local n\n") {
		t.Fatalf("P1-13: expected hoisted `local n` declaration")
	}
	if strings.Count(lua, "n = SV:create(\"Note\")") != 250 {
		t.Fatalf("P1-13: expected 250 reused note creations, got %d", strings.Count(lua, "n = SV:create(\"Note\")"))
	}

	// P1-13(b): FileGuardKey and lyrics must have \n, \r, ", \ escaped so no raw newline breaks string literals.
	wantGuard := fmt.Sprintf(`"bad\nkey\"\\inject\r"`)
	if !strings.Contains(lua, wantGuard) {
		t.Fatalf("P1-13: escaped FileGuardKey %s not found in generated Lua", wantGuard)
	}
	wantLyr := `n:setLyrics("line1\nline2\r\"quote\"\\slash")`
	if !strings.Contains(lua, wantLyr) {
		t.Fatalf("P1-13: escaped lyric %s not found in generated Lua", wantLyr)
	}
}

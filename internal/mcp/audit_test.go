package mcp

import (
	"encoding/json"
	"testing"
)

func TestAuditMultiTempoIntegrationAndSingleNoteBreath(t *testing.T) {
	// Segment 0: col 0..160 at 120 BPM (1 col = 0.125s -> col 160 = 20.0s)
	// Segment 1: col 160.. at 60 BPM (1 col = 0.25s)
	// Note A: col 144, dur 16 -> 18.0s..20.0s (2.0s real, MUST NOT trigger false >8s breath warning!)
	// Note B: col 192 (gap 32 cols = 8.0s rest!), dur 40 -> 28.0s..38.0s (10.0s single note, MUST trigger breath warning!)
	// Voice 2: Violin (1-based GM program 41 -> [55..100]), note MIDI 60 (C4) MUST NOT trigger range warning!
	// Voice 3: Synth Bass 2 (1-based GM program 40 -> [28..67]), note MIDI 40 (E2) MUST NOT trigger Violin range warning!
	ast := map[string]any{
		"timeSegs": []map[string]any{
			{"work": 0, "startCol": 160, "measureBase": 10, "mcols": 16, "tempo": 60.0},
			{"work": 0, "startCol": 0, "measureBase": 0, "mcols": 16, "tempo": 120.0},
		},
		"voices": []map[string]any{
			{
				"index": 0, "workIdx": 0, "id": "LV", "nameZh": "主唱", "line": 4, "program": 53, "kind": 0,
				"isMelody": true, "lyricLines": []int{5},
				"notes": []map[string]any{
					{"col": 144, "dur": 16, "midi": 60, "isRest": false, "tieStop": false},
					{"col": 192, "dur": 40, "midi": 62, "isRest": false, "tieStop": false},
				},
			},
			{
				"index": 1, "workIdx": 0, "id": "VLN", "nameZh": "小提琴", "line": 6, "program": 41, "kind": 0,
				"notes": []map[string]any{{"col": 0, "dur": 4, "midi": 60}},
			},
			{
				"index": 2, "workIdx": 0, "id": "BASS", "nameZh": "贝斯", "line": 7, "program": 40, "kind": 0,
				"notes": []map[string]any{{"col": 0, "dur": 4, "midi": 40}},
			},
		},
	}
	raw, _ := json.Marshal(ast)
	rep := runScoreTheoryAudit(raw, "inline")

	breathCols := []int{}
	for _, iss := range rep.Issues {
		if iss.Category == "range" {
			t.Fatalf("unexpected range false positive: %+v", iss)
		}
		if iss.Category == "breath" {
			breathCols = append(breathCols, iss.Col)
		}
	}
	if len(breathCols) != 1 || breathCols[0] != 192 {
		t.Fatalf("expected exactly 1 breath warning at col 192 (not 144), got %v (all issues: %+v)", breathCols, rep.Issues)
	}
}

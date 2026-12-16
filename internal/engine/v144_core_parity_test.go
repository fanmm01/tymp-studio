package engine_test

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/sv2"
)

func testCoreDir() string {
	if env := strings.TrimSpace(os.Getenv("TYMP_CORE_DIR")); env != "" {
		return env
	}
	return "../../core"
}

func newV144Engine(t *testing.T) *engine.Engine {
	t.Helper()
	eng := engine.New(testCoreDir())
	t.Cleanup(func() { eng.Close() })
	return eng
}

func TestV144_C99CoreRegressions(t *testing.T) {
	eng := newV144Engine(t)
	ctx := context.Background()

	t.Run("P0-6 truncated UTF-8 lyric never OOB-reads or breaks JSON", func(t *testing.T) {
		// Trailing incomplete 3-byte UTF-8 lead byte 0xE4 directly before EOF/newline
		score := "UTF8Test\n{ |4/4 |=C |vb120 }||\n>4||1   2   3   4   |\n/*lyrics*/ ||\xe4\n}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("P0-6: ParseAST crashed or failed on truncated UTF-8 lyric: %v", err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("P0-6: invalid JSON output: %v", err)
		}
	})

	t.Run("P1-8 natural tilde consistent in G major across k=0 and k>=1 and cancels fixed accidental", func(t *testing.T) {
		scoreG := "GKey\n{ |4/4 |=G |vb120 }||\n  ||~   ~           |\n>4||7   7           |\n}||\n"
		rawG, err := eng.ParseAST(ctx, scoreG, false)
		if err != nil {
			t.Fatalf("ParseAST G major failed: %v", err)
		}
		var astG struct {
			Voices []struct {
				Notes []struct {
					Midi  int `json:"midi"`
					Alter int `json:"alter"`
				} `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(rawG, &astG); err != nil || len(astG.Voices) == 0 || len(astG.Voices[0].Notes) < 2 {
			t.Fatalf("bad G major AST: %v", err)
		}
		n0, n1 := astG.Voices[0].Notes[0], astG.Voices[0].Notes[1]
		if n0.Midi != n1.Midi || n0.Midi != 66 {
			t.Fatalf("P1-8: G major ~ notes must match key-diatonic F#4 (66); got n0=%+v n1=%+v", n0, n1)
		}

		// Inline 7~ cancels |@[7-] in C major -> B natural (MIDI 71)
		scoreFix := "FixCancel\n{ |4/4 |=C |vb120 }||\n  |||@[7-]          |\n>4||7   7~  7       |\n}||\n"
		rawF, err := eng.ParseAST(ctx, scoreFix, false)
		if err != nil {
			t.Fatalf("ParseAST inline ~ failed: %v", err)
		}
		var astF struct {
			Voices []struct {
				Notes []struct {
					Midi int `json:"midi"`
				} `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(rawF, &astF); err != nil || len(astF.Voices[0].Notes) < 3 {
			t.Fatalf("bad inline ~ AST: %v", err)
		}
		if astF.Voices[0].Notes[0].Midi != 70 || astF.Voices[0].Notes[1].Midi != 71 || astF.Voices[0].Notes[2].Midi != 70 {
			t.Fatalf("P1-8: expected [70, 71, 70] for 7 / 7~ / 7 under |@[7-], got %+v", astF.Voices[0].Notes)
		}
	})

	t.Run("P1-9 empty continuation group does not overwrite Group 0 meter/tempo", func(t *testing.T) {
		score := "EmptyCont\n{ |4/4 |=C |vb120 }||\n>4||1   2   3   4   |\n}||\n{ |3/4 |vb90 }||\n>4||                |\n}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST failed: %v", err)
		}
		var ast struct {
			TimeSegs []struct {
				StartCol int     `json:"startCol"`
				Beats    int     `json:"beats"`
				Tempo    float64 `json:"tempo"`
			} `json:"timeSegs"`
		}
		if err := json.Unmarshal(raw, &ast); err != nil || len(ast.TimeSegs) == 0 {
			t.Fatalf("bad AST: %v", err)
		}
		for _, ts := range ast.TimeSegs {
			if ts.StartCol == 0 && (ts.Beats != 4 || math.Abs(ts.Tempo-120) > 0.1) {
				t.Fatalf("P1-9: empty continuation group clobbered startCol=0 TimeSeg: %+v", ast.TimeSegs)
			}
		}
		tmpDir := t.TempDir()
		srcPath := filepath.Join(tmpDir, "empty.tymp")
		dstPath := filepath.Join(tmpDir, "empty.musicxml")
		_ = os.WriteFile(srcPath, []byte(score), 0o644)
		if _, err := eng.ExportMusicXML(ctx, srcPath, dstPath, false, false, false); err != nil {
			t.Fatalf("P1-9: ExportMusicXML failed: %v", err)
		}
		xmlBytes, err := os.ReadFile(dstPath)
		if err != nil {
			t.Fatalf("P1-9: ReadFile musicxml failed: %v", err)
		}
		var xchk any
		if err := xml.Unmarshal(xmlBytes, &xchk); err != nil {
			t.Fatalf("P1-9: invalid MusicXML: %v", err)
		}
	})

	t.Run("P1-10 cross-barline tuplet splits only straddling member without doubling group", func(t *testing.T) {
		// 4/4 (16 cols/measure): %123 starts at col 14 spanning 4 cols (cols 14..18) across barline at col 16.
		score := "CrossBar\n{ |4/4 |=C |vb120 }||\n>4||1           2 %123  |\n}||\n"
		tmpDir := t.TempDir()
		srcPath := filepath.Join(tmpDir, "cross.tymp")
		dstPath := filepath.Join(tmpDir, "cross.musicxml")
		_ = os.WriteFile(srcPath, []byte(score), 0o644)
		if _, err := eng.ExportMusicXML(ctx, srcPath, dstPath, false, false, false); err != nil {
			t.Fatalf("ExportMusicXML failed: %v", err)
		}
		xmlBytes, err := os.ReadFile(dstPath)
		if err != nil {
			t.Fatalf("ReadFile musicxml failed: %v", err)
		}
		type xmlNote struct {
			Rest  *struct{} `xml:"rest"`
			Pitch struct {
				Step string `xml:"step"`
			} `xml:"pitch"`
			Duration int `xml:"duration"`
			Ties     []struct {
				Type string `xml:"type,attr"`
			} `xml:"tie"`
		}
		type xmlDoc struct {
			Parts []struct {
				Measures []struct {
					Notes []xmlNote `xml:"note"`
				} `xml:"measure"`
			} `xml:"part"`
		}
		var doc xmlDoc
		if err := xml.Unmarshal(xmlBytes, &doc); err != nil || len(doc.Parts) == 0 {
			t.Fatalf("invalid MusicXML: %v", err)
		}
		var pitchedOnsets []string
		for _, m := range doc.Parts[0].Measures {
			for _, n := range m.Notes {
				if n.Duration <= 0 {
					t.Fatalf("P1-10: zero/negative duration note in cross-barline tuplet: %+v", n)
				}
				if n.Rest != nil {
					continue
				}
				isTieStop := false
				for _, ti := range n.Ties {
					if ti.Type == "stop" {
						isTieStop = true
					}
				}
				if !isTieStop {
					pitchedOnsets = append(pitchedOnsets, n.Pitch.Step)
				}
			}
		}
		// Expect C (1), D (2), C (1 of %123), D (2 of %123), E (3 of %123) -> 5 distinct onsets, NOT 8!
		if strings.Join(pitchedOnsets, ",") != "C,D,C,D,E" {
			t.Fatalf("P1-10: cross-barline tuplet corrupted onsets: got %v, want [C D C D E]", pitchedOnsets)
		}
	})

	t.Run("P1-11 prime bracket LCM does not overflow int32 divisions", func(t *testing.T) {
		score := "PrimeLCM\n{ |4/4 |=C |vb120 }||\n>4||[1234567]       [12345671234]   [1234567123456] [12345671234567123] [1234567123456712345] [12345671234567123456712] |\n}||\n"
		tmpDir := t.TempDir()
		srcPath := filepath.Join(tmpDir, "prime.tymp")
		dstPath := filepath.Join(tmpDir, "prime.musicxml")
		_ = os.WriteFile(srcPath, []byte(score), 0o644)
		if _, err := eng.ExportMusicXML(ctx, srcPath, dstPath, false, false, false); err != nil {
			t.Fatalf("P1-11: ExportMusicXML failed on prime brackets: %v", err)
		}
		xmlBytes, err := os.ReadFile(dstPath)
		if err != nil {
			t.Fatalf("ReadFile failed: %v", err)
		}
		if strings.Contains(string(xmlBytes), "<duration>-") || strings.Contains(string(xmlBytes), "<duration>0<") {
			t.Fatalf("P1-11: detected negative or zero <duration> from int32 LCM overflow")
		}
	})

	t.Run("P1-12 extreme tempo and ratio operands stay finite valid JSON", func(t *testing.T) {
		score := "ExtremeTempo\n{ |4/4 |=C |vb1e309 }||\n  |||vs1e-308-1000 |vb0x1p7 |\n>4||1   2   3   4           |\n}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("P1-12: ParseAST failed: %v", err)
		}
		s := string(raw)
		if strings.Contains(strings.ToLower(s), ":inf") || strings.Contains(strings.ToLower(s), ":nan") {
			t.Fatalf("P1-12: non-finite float leaked into JSON: %s", s)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("P1-12: output JSON invalid: %v", err)
		}
	})

	t.Run("P1-14 hold underscore respects silence gap, sustains full chord, and survives expanded export", func(t *testing.T) {
		// (a) %123- followed by silence gap then _ must NOT tie across gap.
		scoreGap := "HoldGap\n{ |4/4 |=C |vb120 }||\n>4||%123-   0   _   |\n}||\n"
		rawGap, err := eng.ParseAST(ctx, scoreGap, false)
		if err != nil {
			t.Fatalf("ParseAST HoldGap failed: %v", err)
		}
		var astGap struct {
			Voices []struct {
				Notes []struct {
					Col     int  `json:"col"`
					IsRest  bool `json:"isRest"`
					TieStop bool `json:"tieStop"`
				} `json:"notes"`
			} `json:"voices"`
		}
		_ = json.Unmarshal(rawGap, &astGap)
		for _, n := range astGap.Voices[0].Notes {
			if n.Col >= 12 && n.TieStop {
				t.Fatalf("P1-14(a): hold _ after rest gap erroneously tied: %+v", astGap.Voices[0].Notes)
			}
		}

		// (b) Chord {135} followed by _ sustains ALL 3 tones (60, 64, 67).
		scoreChord := "HoldChord\n{ |4/4 |=C |vb120 }||\n>4||{135}   _       |\n}||\n"
		rawChord, err := eng.ParseAST(ctx, scoreChord, false)
		if err != nil {
			t.Fatalf("ParseAST HoldChord failed: %v", err)
		}
		var astChord struct {
			Voices []struct {
				Notes []struct {
					Col     int  `json:"col"`
					Midi    int  `json:"midi"`
					TieStop bool `json:"tieStop"`
				} `json:"notes"`
			} `json:"voices"`
		}
		_ = json.Unmarshal(rawChord, &astChord)
		var heldMidis []int
		for _, n := range astChord.Voices[0].Notes {
			if n.TieStop {
				heldMidis = append(heldMidis, n.Midi)
			}
		}
		if len(heldMidis) != 3 {
			t.Fatalf("P1-14(b): expected 3 sustained chord tones, got %v (all=%+v)", heldMidis, astChord.Voices[0].Notes)
		}

		// (c) .expanded.tymp preserves explicit _ hold
		tmpDir := t.TempDir()
		srcPath := filepath.Join(tmpDir, "hold.tymp")
		dstPath := filepath.Join(tmpDir, "hold.musicxml")
		_ = os.WriteFile(srcPath, []byte(scoreChord), 0o644)
		if _, err := eng.ExportMusicXML(ctx, srcPath, dstPath, false, true, false); err != nil {
			t.Fatalf("Export expanded failed: %v", err)
		}
		expBytes, err := os.ReadFile(filepath.Join(tmpDir, "opt", "hold.expanded.tymp"))
		if err != nil {
			t.Fatalf("ReadFile expanded failed: %v", err)
		}
		if !strings.Contains(string(expBytes), "_") {
			t.Fatalf("P1-14(c): .expanded.tymp dropped explicit _ hold:\n%s", string(expBytes))
		}
	})

	t.Run("P1-15 SVP ritardando after 6/8 vbr100 -> 4/4 ramps down from 100 not 150", func(t *testing.T) {
		score := "SVPRit\n{ |6/8 |=C |vbr100 |4/4             }||\n  ||                |rit.           |\n>4||1 2 3 4 5 6     1   2   3   4   |\n}||\n"
		svpExp := sv2.NewExporter(eng)
		svpBytes, _, err := svpExp.ExportBytes(ctx, score, sv2.ExportOptions{VocalsOnly: true})
		if err != nil {
			t.Fatalf("P1-15: SVP export failed: %v", err)
		}
		var svp struct {
			Time struct {
				Tempo []struct {
					Position int64   `json:"position"`
					BPM      float64 `json:"bpm"`
				} `json:"tempo"`
			} `json:"time"`
		}
		if err := json.Unmarshal(svpBytes, &svp); err != nil {
			t.Fatalf("bad SVP JSON: %v", err)
		}
		// After position of 4/4 switch (12 cols = 3 quarters = 2116800000 blicks), all rit. tempos must be <= 100.5!
		const bar2Pos = int64(3) * 705600000
		sawAfter := false
		for _, tp := range svp.Time.Tempo {
			if tp.Position >= bar2Pos {
				sawAfter = true
				if tp.BPM > 100.5 {
					t.Fatalf("P1-15: rit. jumped UP to %.2f BPM after 6/8->4/4 switch (all=%+v)", tp.BPM, svp.Time.Tempo)
				}
			}
		}
		if !sawAfter {
			t.Fatalf("P1-15: expected tempo events at/after 4/4 barline, got %+v", svp.Time.Tempo)
		}
	})

	t.Run("P2-8 contiguous |4/4|vs6-4 does not double-modulate under |vbr", func(t *testing.T) {
		score := "ContigVS\n{ |6/8 |=C |vbr100  |4/4|vs6-4      }||\n>4||1 2 3 4 5 6     1   2   3   4   |\n}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST failed: %v", err)
		}
		var ast struct {
			Directions []struct {
				Kind  string  `json:"kind"`
				Col   int     `json:"col"`
				Tempo float64 `json:"tempo"`
			} `json:"directions"`
		}
		_ = json.Unmarshal(raw, &ast)
		// 6/8 |vbr100 => 150 qBPM. |vs6-4 means 6 old 8ths (3 old quarters = 1.2s) == 4 new quarters -> 4/(1.2/60) = 200 qBPM?
		// Wait: |vsA-B multiplies active qBPM by B/A = 4/6 = 100 qBPM (not 150 -> 100 -> 66.67!).
		for _, d := range ast.Directions {
			if d.Kind == "tempo" && d.Tempo < 80 {
				t.Fatalf("P2-8: double-modulated tempo %.2f detected (dirs=%+v)", d.Tempo, ast.Directions)
			}
		}
	})

	t.Run("P2-9 UTF-8 chord symbols and CJK lyrics preserve character columns", func(t *testing.T) {
		// "Cø7     Am7" -> Cø7 is 3 visual chars (4 UTF-8 bytes), 5 spaces -> Am7 is at char col 8, not byte col 9!
		score := "UTF8Cols\n{ |4/4 |=C |vb120 }||\nchords:||Cø7     Am7     |\n>4||1   2   3   4   |\n}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST failed: %v", err)
		}
		var ast struct {
			Chords []struct {
				Raw string `json:"raw"`
				Col int    `json:"col"`
			} `json:"chords"`
		}
		_ = json.Unmarshal(raw, &ast)
		if len(ast.Chords) < 2 || ast.Chords[1].Col != 8 {
			t.Fatalf("P2-9: expected Am7 at char col 8 after Cø7, got %+v", ast.Chords)
		}
	})

	t.Run("P3-3 daemon resets parser globals for deterministic grpId across repeated parses", func(t *testing.T) {
		score := "DaemonDet\n{ |4/4 |=C |vb120 }||\n>4||%123    4   5   |\n}||\n"
		raw1, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST #1 failed: %v", err)
		}
		raw2, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST #2 failed: %v", err)
		}
		type miniAst struct {
			Voices []struct {
				Notes []struct {
					GrpID int `json:"grpId"`
				} `json:"notes"`
			} `json:"voices"`
		}
		var a1, a2 miniAst
		_ = json.Unmarshal(raw1, &a1)
		_ = json.Unmarshal(raw2, &a2)
		if a1.Voices[0].Notes[0].GrpID != a2.Voices[0].Notes[0].GrpID {
			t.Fatalf("P3-3: non-deterministic daemon grpId across calls: %d vs %d",
				a1.Voices[0].Notes[0].GrpID, a2.Voices[0].Notes[0].GrpID)
		}
	})
}

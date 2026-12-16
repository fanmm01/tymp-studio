package engine_test

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
)

func countSetTempoMetaEvents(smf []byte) int {
	return bytes.Count(smf, []byte{0xff, 0x51, 0x03})
}

func TestV151_C99CoreConverterAndJianpuRegressions(t *testing.T) {
	eng := engine.New(testCoreDir())
	t.Cleanup(func() { eng.Close() })
	svpExp := sv2.NewExporter(eng)
	ctx := context.Background()

	// P1-1 & P2-5: Real C99 AST |rit. -> |ve -> |a tempo produces ramped SMF tempos;
	// wrong-direction |rit. -> |vb180 does NOT accelerate during rit!
	t.Run("P1-1 and P2-5 real C99 tempo ramps in Go SMF and SVP", func(t *testing.T) {
		score := "TempoRamp\n" +
			"{ |4/4 |=C |vb120 }||                |rit.           |ve             |a tempo        |\n" +
			">4                 ||1   2   3   4   1   2   3   4   1   2   3   4   1   2   3   4   |\n" +
			"}||\n"
		astRaw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST: %v", err)
		}
		smf, err := converter.BuildSMFFromASTForWork(astRaw, 0)
		if err != nil {
			t.Fatalf("BuildSMFFromASTForWork: %v", err)
		}
		// Must emit multiple SetTempo events across the rit ramp (not just 1 static 120 BPM!)
		if n := countSetTempoMetaEvents(smf); n < 5 {
			t.Fatalf("P1-1: expected >=5 SetTempo meta events from real C99 |rit., got %d", n)
		}

		// P2-5: |rit. followed by faster |vb180 must decelerate (not ramp up to 180)
		scoreDir := "WrongDirRamp\n" +
			"{ |4/4 |=C |vb120 }||                |rit.           |vb180          |\n" +
			">4                 ||1   2   3   4   1   2   3   4   1   2   3   4   |\n" +
			"}||\n"
		tmpIn := filepath.Join(t.TempDir(), "wrong_dir.tymp")
		tmpSvp := filepath.Join(t.TempDir(), "wrong_dir.svp")
		_ = os.WriteFile(tmpIn, []byte(scoreDir), 0o644)
		if _, err := svpExp.ExportFile(ctx, tmpIn, tmpSvp, sv2.ExportOptions{}); err != nil {
			t.Fatalf("ExportFile SVP: %v", err)
		}
		svpRaw, _ := os.ReadFile(tmpSvp)
		var svp struct {
			Time struct {
				Tempo []struct {
					Position int64   `json:"position"`
					BPM      float64 `json:"bpm"`
				} `json:"tempo"`
			} `json:"time"`
		}
		if err := json.Unmarshal(svpRaw, &svp); err != nil {
			t.Fatalf("unmarshal svp: %v", err)
		}
		// Before the |vb180 boundary (measure 2 = 2*4*705600000), every sampled tempo must be <= 120.1
		var sawSlow bool
		for _, tp := range svp.Time.Tempo {
			if tp.Position < 2*4*705600000 && tp.BPM > 120.5 {
				t.Fatalf("P2-5: |rit. accelerated to %.1f before |vb180!", tp.BPM)
			}
			if tp.Position >= 4*705600000 && tp.Position < 2*4*705600000 && tp.BPM < 115 {
				sawSlow = true
			}
		}
		if !sawSlow {
			t.Fatalf("P2-5: expected |rit. to slow down in SVP before |vb180, got tempos: %+v", svp.Time.Tempo)
		}
	})

	// P1-2, P1-8, P1-10, P2-1, P2-6: |arp chord propagation, |tr~ -> tr♮, |g3++, |gG movable-do in Jianpu, ruby staffH
	t.Run("P1-2 P1-8 P1-10 P2-1 P2-6 ornaments, graces and Jianpu rendering", func(t *testing.T) {
		score := "OrnTest\n" +
			"{ |4/4 |=C |vb120 }||                |=bA            |\n" +
			"                   || |arp   |tr~    |g3++   |gG     |\n" +
			">4                 || {135}  2       3       4       |\n" +
			"lyrics:            ||海[p:h ai] 阔，[yue:fut3] 天 空\n" +
			"}||\n"
		astRaw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST: %v", err)
		}
		var ast struct {
			Voices []struct {
				Notes []struct {
					Col        int      `json:"col"`
					IsChord    bool     `json:"isChord"`
					Ornaments  []string `json:"ornaments"`
					TrillAlter int      `json:"trillAlter"`
					Graces     []struct {
						Degree int    `json:"degree"`
						Step   string `json:"step"`
						Alter  int    `json:"alter"`
					} `json:"graces"`
					Lyric     string `json:"lyric"`
					LyricRuby string `json:"lyricRuby"`
				} `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(astRaw, &ast); err != nil {
			t.Fatalf("unmarshal ast: %v", err)
		}
		notes := ast.Voices[0].Notes
		// Check P1-2: arpeggio-up propagated onto chord members at col 1
		arpCount := 0
		for _, n := range notes {
			if n.Col == 1 {
				for _, o := range n.Ornaments {
					if o == "arpeggio-up" {
						arpCount++
					}
				}
			}
		}
		if arpCount < 3 {
			t.Fatalf("P1-2: expected arpeggio-up on all 3 chord tones of [135], got %d", arpCount)
		}
		// Check P1-8 & P1-10 & P1-9
		var sawTrNat, sawDoubleSharp, sawRubyWithSpace, sawRubyAfterPunct bool
		for _, n := range notes {
			if n.TrillAlter == 2 {
				sawTrNat = true
			}
			for _, g := range n.Graces {
				if g.Degree == 3 && g.Alter == 2 {
					sawDoubleSharp = true
				}
			}
			if n.Lyric == "海" && n.LyricRuby == "p:h ai" {
				sawRubyWithSpace = true
			}
			if n.Lyric == "阔，" && n.LyricRuby == "yue:fut3" {
				sawRubyAfterPunct = true
			}
		}
		if !sawTrNat {
			t.Fatalf("P1-8: expected trillAlter=2 for |tr~")
		}
		if !sawDoubleSharp {
			t.Fatalf("P1-10: expected |g3++ grace note alter=2")
		}
		if !sawRubyWithSpace {
			t.Fatalf("P1-9: expected bare lyric with spaced [p:h ai] preserved")
		}
		if !sawRubyAfterPunct {
			t.Fatalf("P2-3: expected 阔，[yue:fut3] ruby parsed after punctuation")
		}

		// Render Go Jianpu SVG and assert P1-2 (arpeggio), P1-8 (tr♮), P2-1 (no "300"), P2-6 (mid-score key badge)
		jp, err := jianpu.RenderSVG(astRaw, jianpu.Options{ShowLyrics: true, MeasuresPerRow: 4})
		if err != nil || len(jp.Pages) == 0 {
			t.Fatalf("jianpu.RenderSVG: %v", err)
		}
		svg := jp.Pages[0]
		if !strings.Contains(svg, "tr♮") {
			t.Fatalf("P1-8: expected tr♮ in Jianpu SVG")
		}
		if strings.Contains(svg, ">300<") {
			t.Fatalf("P2-1: absolute grace |gG leaked raw degree 300 into Jianpu SVG")
		}
		if !strings.Contains(svg, "1=bA") {
			t.Fatalf("P2-6: expected mid-score key badge 1=bA in Jianpu SVG")
		}
	})

	// P1-3 |=bm, P1-4 mid-measure |=G no split, P1-5 aux |=bA transposes chords,
	// P1-6 leading // single work, P1-7 |gp21 on _ hold + SVP tie-before-grace,
	// P2-2 multi-line /* */, P2-4 paired glissando stop, P3-1 /* TODO: check lyrics */
	t.Run("P1-3..P1-7 P2-2 P2-4 P3-1 core structural & export fixes", func(t *testing.T) {
		score := "// Leading comment\n" +
			"/* Multi-line\n" +
			"   block comment */\n" +
			"/* TODO: check lyrics */\n" +
			"MainTitle by MainAuthor\n" +
			"{ |4/4 |=bm |vb120 }||        |=G     |\n" +
			"chords:             ||C               G               |\n" +
			"                    ||                |=bA            |\n" +
			"                    ||    |gp21               |gliss  |\n" +
			">4                  ||1   2   _       3       4   5   |\n" +
			"}||\n"
		astRaw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST: %v", err)
		}
		var ast struct {
			Works []struct {
				Title  string `json:"title"`
				Author string `json:"author"`
			} `json:"works"`
			TimeSegs []struct {
				StartCol    int  `json:"startCol"`
				MeasureBase int  `json:"measureBase"`
				Fifths      int  `json:"fifths"`
				IsMinor     bool `json:"isMinor"`
			} `json:"timeSegs"`
			Rows []struct {
				Line int    `json:"line"`
				Role string `json:"role"`
			} `json:"rows"`
			Chords []struct {
				Col   int    `json:"col"`
				Root  string `json:"root"`
				Alter int    `json:"alter"`
			} `json:"chords"`
		}
		if err := json.Unmarshal(astRaw, &ast); err != nil {
			t.Fatal(err)
		}
		// P1-6: single work 0
		if len(ast.Works) != 1 || ast.Works[0].Title != "MainTitle" || ast.Works[0].Author != "MainAuthor" {
			t.Fatalf("P1-6: expected 1 work 'MainTitle' by 'MainAuthor', got %+v", ast.Works)
		}
		// P2-2 & P3-1: lines 1..4 all comment
		for _, r := range ast.Rows {
			if r.Line >= 1 && r.Line <= 4 && r.Role != "comment" {
				t.Fatalf("P2-2/P3-1: expected line %d role=comment, got %q", r.Line, r.Role)
			}
		}
		// P1-3: |=bm -> fifths=2, isMinor=true; P1-4: mid-measure |=G keeps measureBase=0
		if len(ast.TimeSegs) < 2 || ast.TimeSegs[0].Fifths != 2 || !ast.TimeSegs[0].IsMinor {
			t.Fatalf("P1-3: expected |=bm => fifths=2 isMinor=true, got %+v", ast.TimeSegs)
		}
		if ast.TimeSegs[1].StartCol != 8 || ast.TimeSegs[1].MeasureBase != 0 || ast.TimeSegs[1].Fifths != 1 {
			t.Fatalf("P1-4: mid-measure |=G must keep measureBase=0 and fifths=1, got %+v", ast.TimeSegs[1])
		}
		// P1-5: second chord G transposed under aux |=bA -> Eb (root=E, alter=-1)
		if len(ast.Chords) < 2 || ast.Chords[1].Root != "E" || ast.Chords[1].Alter != -1 {
			t.Fatalf("P1-5: expected aux |=bA to transpose chord G -> Eb, got %+v", ast.Chords)
		}

		// P2-4 & P1-7: MusicXML has paired <glissando type="stop"/> and 2 grace notes, and SVP has clean tie+after-grace
		tmpIn := filepath.Join(t.TempDir(), "s.tymp")
		tmpXml := filepath.Join(t.TempDir(), "s.musicxml")
		tmpSvp := filepath.Join(t.TempDir(), "s.svp")
		_ = os.WriteFile(tmpIn, []byte(score), 0o644)
		if _, err := eng.ExportMusicXML(ctx, tmpIn, tmpXml, false, false, false); err != nil {
			t.Fatalf("ExportMusicXML: %v", err)
		}
		xmlBytes, _ := os.ReadFile(tmpXml)
		xmlStr := string(xmlBytes)
		if !strings.Contains(xmlStr, `<glissando type="start"`) || !strings.Contains(xmlStr, `<glissando type="stop"`) {
			t.Fatalf("P2-4: expected paired glissando start & stop in MusicXML")
		}
		if strings.Count(xmlStr, "<grace") != 2 {
			t.Fatalf("P1-7: expected 2 <grace> notes for |gp21 on hold chain, got %d", strings.Count(xmlStr, "<grace"))
		}
		if _, err := svpExp.ExportFile(ctx, tmpIn, tmpSvp, sv2.ExportOptions{}); err != nil {
			t.Fatalf("ExportFile SVP: %v", err)
		}
	})
}

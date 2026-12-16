package engine_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/sv2"
)

func TestV150_C99CoreSemantics(t *testing.T) {
	eng := engine.New(testCoreDir())
	t.Cleanup(func() { eng.Close() })
	ctx := context.Background()

	t.Run("Ab major spellings, #G enharmonic normalization & mid-group modulation", func(t *testing.T) {
		spellings := []string{"|=bA", "|=Ab", "|=-A", "|=A-", "|=♭A", "|=#G"}
		for _, sp := range spellings {
			score := "KeySpell\n{ |4/4 " + sp + " |vb120 }||\n>4||1   2   3   4   |\n}||\n"
			raw, err := eng.ParseAST(ctx, score, false)
			if err != nil {
				t.Fatalf("ParseAST failed for %s: %v", sp, err)
			}
			var ast struct {
				TimeSegs []struct {
					Fifths   int    `json:"fifths"`
					KeyRoot  string `json:"keyRoot"`
					KeyAlter int    `json:"keyAlter"`
				} `json:"timeSegs"`
				Voices []struct {
					Notes []struct {
						Midi  int    `json:"midi"`
						Step  string `json:"step"`
						Alter int    `json:"alter"`
					} `json:"notes"`
				} `json:"voices"`
			}
			if err := json.Unmarshal(raw, &ast); err != nil {
				t.Fatalf("unmarshal %s: %v", sp, err)
			}
			if len(ast.TimeSegs) == 0 || ast.TimeSegs[0].Fifths != -4 {
				t.Fatalf("%s: expected fifths=-4, got %+v", sp, ast.TimeSegs)
			}
			if len(ast.Voices) == 0 || len(ast.Voices[0].Notes) < 1 || ast.Voices[0].Notes[0].Midi != 68 {
				t.Fatalf("%s: expected degree 1 MIDI=68 (Ab4), got %+v", sp, ast.Voices)
			}
		}

		// Mid-group modulation on group head after || AND on aux row (no phantom note A!)
		modScore := "MidMod\n" +
			"{ |4/4 |=C |vb120 }||                |=bA            |\n" +
			"chords:            ||C               C               |\n" +
			">4                 ||1   2   3   4   1   2   3   4   |\n" +
			"}||\n"
		raw, err := eng.ParseAST(ctx, modScore, false)
		if err != nil {
			t.Fatalf("ParseAST mid-group mod failed: %v", err)
		}
		var ast struct {
			TimeSegs []struct {
				StartCol int `json:"startCol"`
				Fifths   int `json:"fifths"`
			} `json:"timeSegs"`
			Chords []struct {
				Col   int    `json:"col"`
				Root  string `json:"root"`
				Alter int    `json:"alter"`
			} `json:"chords"`
			Voices []struct {
				Notes []struct {
					Col  int `json:"col"`
					Midi int `json:"midi"`
				} `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(raw, &ast); err != nil {
			t.Fatalf("unmarshal mid-group mod: %v", err)
		}
		if len(ast.TimeSegs) < 2 || ast.TimeSegs[0].Fifths != 0 || ast.TimeSegs[1].Fifths != -4 || ast.TimeSegs[1].StartCol != 16 {
			t.Fatalf("expected 2 timeSegs (0 -> -4 at col 16), got %+v", ast.TimeSegs)
		}
		notes := ast.Voices[0].Notes
		if len(notes) != 8 {
			t.Fatalf("expected 8 notes, got %d: %+v", len(notes), notes)
		}
		if notes[0].Midi != 60 || notes[4].Midi != 68 {
			t.Fatalf("expected note[0]=60 (C4) and modulated note[4]=68 (Ab4), got %+v", notes)
		}
		if len(ast.Chords) != 2 || ast.Chords[0].Root != "C" || ast.Chords[1].Root != "A" || ast.Chords[1].Alter != -1 {
			t.Fatalf("expected chord[1] transposed to Ab, got %+v", ast.Chords)
		}

		// Aux row |=bA must modulate and NOT emit phantom note A
		auxMod := "AuxMod\n{ |4/4 |=C |vb120 }||\n  ||                |=bA            |\n>4||1   2   3   4   1   2   3   4   |\n}||\n"
		rawAux, err := eng.ParseAST(ctx, auxMod, false)
		if err != nil {
			t.Fatalf("ParseAST aux mod failed: %v", err)
		}
		var astAux struct {
			Voices []struct {
				Notes []struct {
					Col  int `json:"col"`
					Midi int `json:"midi"`
				} `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(rawAux, &astAux); err != nil {
			t.Fatalf("unmarshal aux mod: %v", err)
		}
		if len(astAux.Voices) != 1 || len(astAux.Voices[0].Notes) != 8 || astAux.Voices[0].Notes[4].Midi != 68 {
			t.Fatalf("aux row |=bA must modulate without phantom notes, got %+v", astAux.Voices)
		}
	})

	t.Run("Tempo ramp directions |rit |accel |ve |vr |a tempo |fermata", func(t *testing.T) {
		score := "TempoRamp\n" +
			"{ |4/4 |=C |vb120 }||        |rit.           |ve             |accel.         |a tempo        |\n" +
			">4                 ||1   2   3   4   5   6   7   8   1   2   3   4   5   6   7   8           |\n" +
			"}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST tempo ramp failed: %v", err)
		}
		var ast struct {
			Directions []struct {
				Col       int     `json:"col"`
				Kind      string  `json:"kind"`
				TempoKind string  `json:"tempoKind"`
				Tempo     float64 `json:"tempo"`
				Text      string  `json:"text"`
			} `json:"directions"`
		}
		if err := json.Unmarshal(raw, &ast); err != nil {
			t.Fatalf("unmarshal tempo ramp: %v", err)
		}
		wantKinds := map[string]bool{"rit": false, "ve": false, "accel": false, "vr": false}
		var veTempo, vrTempo float64
		for _, d := range ast.Directions {
			if _, ok := wantKinds[d.TempoKind]; ok {
				wantKinds[d.TempoKind] = true
			}
			if d.TempoKind == "ve" {
				veTempo = d.Tempo
			}
			if d.TempoKind == "vr" {
				vrTempo = d.Tempo
			}
		}
		for k, seen := range wantKinds {
			if !seen {
				t.Fatalf("missing direction tempoKind=%q in %+v", k, ast.Directions)
			}
		}
		if veTempo < 90 || veTempo > 96 {
			t.Fatalf("expected |ve to lock ramped tempo around 120*0.78=93.6, got %.2f", veTempo)
		}
		if vrTempo < 90 || vrTempo > 96 {
			t.Fatalf("expected |a tempo after |ve+|accel to restore pre-accel tempo (~93.6), got %.2f", vrTempo)
		}
	})

	t.Run("Ornaments & grace notes in AST, MusicXML & SVP", func(t *testing.T) {
		score := "OrnTest\n" +
			"{ |4/4 |=C |vb120 }||\n" +
			"  |||g32    |ga4    |tr+    |mord   |gp21   |stac   |\n" +
			">4||1       5       3       2       6       1       |\n" +
			"/*lyrics*/ ||*l|\"长[cháng]安行[xíng]歌[p:g e]声好\"\n" +
			"}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST ornaments failed: %v", err)
		}
		var ast struct {
			Voices []struct {
				Notes []struct {
					Col        int      `json:"col"`
					Lyric      *string  `json:"lyric"`
					LyricRuby  *string  `json:"lyricRuby"`
					GraceKind  string   `json:"graceKind"`
					Ornaments  []string `json:"ornaments"`
					TrillAlter int      `json:"trillAlter"`
					Graces     []struct {
						Degree int `json:"degree"`
						Midi   int `json:"midi"`
					} `json:"graces"`
				} `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(raw, &ast); err != nil {
			t.Fatalf("unmarshal ornaments: %v", err)
		}
		notes := ast.Voices[0].Notes
		if len(notes) != 6 {
			t.Fatalf("expected 6 notes, got %d", len(notes))
		}
		if notes[0].GraceKind != "acciaccatura" || len(notes[0].Graces) != 2 || notes[0].Graces[0].Degree != 3 || notes[0].Graces[1].Degree != 2 {
			t.Fatalf("note[0] expected 2-note acciaccatura 3,2; got %+v", notes[0])
		}
		if notes[1].GraceKind != "appoggiatura" || len(notes[1].Graces) != 1 || notes[1].Graces[0].Degree != 4 {
			t.Fatalf("note[1] expected appoggiatura 4; got %+v", notes[1])
		}
		if len(notes[2].Ornaments) != 1 || notes[2].Ornaments[0] != "trill" || notes[2].TrillAlter != 1 {
			t.Fatalf("note[2] expected trill+ (trillAlter=1); got %+v", notes[2])
		}
		if len(notes[3].Ornaments) != 1 || notes[3].Ornaments[0] != "mordent" {
			t.Fatalf("note[3] expected mordent; got %+v", notes[3])
		}
		if notes[4].GraceKind != "after" || len(notes[4].Graces) != 2 {
			t.Fatalf("note[4] expected after-grace; got %+v", notes[4])
		}
		if len(notes[5].Ornaments) != 1 || notes[5].Ornaments[0] != "staccato" {
			t.Fatalf("note[5] expected staccato; got %+v", notes[5])
		}
		// Check inline ruby
		if notes[0].Lyric == nil || *notes[0].Lyric != "长" || notes[0].LyricRuby == nil || *notes[0].LyricRuby != "cháng" {
			t.Fatalf("note[0] expected lyric=长 ruby=cháng, got %+v", notes[0])
		}
		if notes[2].Lyric == nil || *notes[2].Lyric != "行" || notes[2].LyricRuby == nil || *notes[2].LyricRuby != "xíng" {
			t.Fatalf("note[2] expected lyric=行 ruby=xíng, got %+v", notes[2])
		}

		// Verify MusicXML emission contains <grace slash="yes"/>, <trill-mark/>, and lyric number="2"
		tmp := t.TempDir()
		srcPath := filepath.Join(tmp, "orn.tymp")
		xmlPath := filepath.Join(tmp, "orn.musicxml")
		_ = os.WriteFile(srcPath, []byte(score), 0o644)
		if _, err := eng.ExportMusicXML(ctx, srcPath, xmlPath, false, false, false); err != nil {
			t.Fatalf("ExportMusicXML failed: %v", err)
		}
		xmlBytes, err := os.ReadFile(xmlPath)
		if err != nil {
			t.Fatalf("read musicxml: %v", err)
		}
		xmlStr := string(xmlBytes)
		for _, want := range []string{`<grace slash="yes"/>`, `<grace/>`, `<trill-mark/>`, `<accidental-mark>sharp</accidental-mark>`, `<staccato/>`, `<lyric number="2"><syllabic>single</syllabic><text>cháng</text></lyric>`} {
			if !strings.Contains(xmlStr, want) {
				t.Fatalf("MusicXML missing %s", want)
			}
		}

		// Verify SVP realizes grace notes and raw phonemes [p:g e]
		exp := sv2.NewExporter(eng)
		svpRaw, _, err := exp.ExportBytes(ctx, score, sv2.ExportOptions{WorkIdx: 0, VocalsOnly: true})
		if err != nil {
			t.Fatalf("ExportBytes SVP failed: %v", err)
		}
		svpStr := string(svpRaw)
		if !strings.Contains(svpStr, `"phonemes":"g e"`) {
			t.Fatalf("SVP missing phonemes \"g e\" from [p:g e]: %s", svpStr)
		}
	})

	t.Run("Comments // and /* ... */ preserve columns, line numbers & /*lyrics*/", func(t *testing.T) {
		score := "// Leading file comment by FakeAuthor\n" +
			"CommentTest by Author\n" +
			"{ |4/4 |=C |vb120 }|| // trailing header comment || fake\n" +
			"// #timestamp: fake timestamp inside comment\n" +
			"/* full line block comment with A B C 1 2 3 */\n" +
			">4||1   /* mid */   2   // trailing 3 4 A B\n" +
			"/*lyrics*/ ||*l|\"天//地\"\n" +
			"}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST comments failed: %v", err)
		}
		var ast struct {
			Works []struct {
				Title string `json:"title"`
			} `json:"works"`
			Rows []struct {
				Line int    `json:"line"`
				Role string `json:"role"`
			} `json:"rows"`
			Voices []struct {
				Notes []struct {
					Col   int     `json:"col"`
					Midi  int     `json:"midi"`
					Lyric *string `json:"lyric"`
				} `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(raw, &ast); err != nil {
			t.Fatalf("unmarshal comments: %v", err)
		}
		if len(ast.Works) != 1 {
			t.Fatalf("comment containing ' by ' must not split works; got %+v", ast.Works)
		}
		if ast.Rows[0].Role != "comment" || ast.Rows[3].Role != "comment" || ast.Rows[4].Role != "comment" {
			t.Fatalf("expected rows 1,4,5 to be role=comment, got %+v", ast.Rows)
		}
		if len(ast.Voices) != 1 || len(ast.Voices[0].Notes) != 2 {
			t.Fatalf("expected exactly 2 notes (no phantoms from comments), got %+v", ast.Voices)
		}
		// Note 2 sits at col 16: "1   /* mid */   2" -> 1(0) + 3 spaces + 9 chars comment + 3 spaces = col 16!
		if ast.Voices[0].Notes[0].Col != 0 || ast.Voices[0].Notes[1].Col != 16 {
			t.Fatalf("inline block comment must preserve column alignment (col 0 and 16), got %+v", ast.Voices[0].Notes)
		}
	})

	t.Run("Unified lyric punctuation never steals slots", func(t *testing.T) {
		score := "PunctTest\n" +
			"{ |4/4 |=C |vb120 }||\n" +
			">4||1   2   3   4   5   6   |\n" +
			"/*lyrics*/ ||*l|\"你 ， 好 , (世)　界 ！ hello美\"\n" +
			"}||\n"
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST punct failed: %v", err)
		}
		var ast struct {
			Voices []struct {
				Notes []struct {
					Lyric *string `json:"lyric"`
				} `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(raw, &ast); err != nil {
			t.Fatalf("unmarshal punct: %v", err)
		}
		want := []string{"你，", "好,", "(世)", "界！", "hello", "美"}
		notes := ast.Voices[0].Notes
		if len(notes) != len(want) {
			t.Fatalf("expected %d notes, got %d", len(want), len(notes))
		}
		for i, w := range want {
			got := ""
			if notes[i].Lyric != nil {
				got = *notes[i].Lyric
			}
			if got != w {
				t.Fatalf("slot %d: want %q, got %q", i, w, got)
			}
		}
	})
}

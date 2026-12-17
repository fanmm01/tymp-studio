package engine_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/engine"
)

func TestComprehensiveChordsAndSlashBassV13(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	// Exercise full v1.3 chord vocabulary on a single chord row (verifies strict chord-row recognition,
	// JSON AST `kind`/`quality`/`bassStep`/`bassAlter`, and MusicXML `<harmony>` + `<degree>` + `<bass>`).
	chordsLine := strings.Join([]string{
		"C", "Cm", "Cdim", "Cmin", "Caug", "Cmaj", "C5",
		"Csus2", "Csus4", "Csus2sus4", "Cadd9", "Cmadd9",
		"C6", "Cm6", "C6/9", "Cm6/9",
		"C7", "Cmaj7", "Cm7", "CmM7", "Cdim7", "Co7", "Cm7b5", "Cmin7",
		"Caug7", "C7#5", "Cmaj7#5", "C7sus4",
		"C9", "Cmaj9", "Cm9", "CmM9", "C11", "Cm11", "Cm11b5",
		"C13", "Cmaj13", "C13sus4",
		"C7b9", "C7#9", "C7b9#5", "Cmaj7#11", "C7alt",
		"C/E", "Am7/G", "D/F#", "C6/9/G",
	}, " ")
	score := "Chord Catalog Test by Tester\n" +
		"instruments:PNO\n" +
		"{ |4/4 |=C |vb120 }||\n" +
		"chords      ||" + chordsLine + "\n" +
		"PNO >4      ||" + strings.Repeat("1   2   3   4   ", 20) + "\n" +
		"}           ||\n"

	raw, err := eng.ParseAST(ctx, score, false)
	if err != nil {
		t.Fatalf("ParseAST failed: %v", err)
	}
	var ast struct {
		Chords []struct {
			Raw       string  `json:"raw"`
			Root      string  `json:"root"`
			Alter     int     `json:"alter"`
			Kind      string  `json:"kind"`
			Quality   string  `json:"quality"`
			BassStep  *string `json:"bassStep"`
			BassAlter int     `json:"bassAlter"`
		} `json:"chords"`
	}
	if err := json.Unmarshal(raw, &ast); err != nil {
		t.Fatalf("unmarshal AST failed: %v", err)
	}
	byRaw := make(map[string]struct {
		root      string
		alter     int
		kind      string
		quality   string
		bassStep  string
		bassAlter int
	})
	for _, c := range ast.Chords {
		bs := ""
		if c.BassStep != nil {
			bs = *c.BassStep
		}
		byRaw[c.Raw] = struct {
			root      string
			alter     int
			kind      string
			quality   string
			bassStep  string
			bassAlter int
		}{c.Root, c.Alter, c.Kind, c.Quality, bs, c.BassAlter}
	}

	wantKinds := map[string]string{
		"C":        "major",
		"Cm":       "minor",
		"Cdim":     "diminished",
		"Cmin":     "diminished",
		"Caug":     "augmented",
		"Cmaj":     "augmented",
		"C5":       "power",
		"Csus2":    "suspended-second",
		"Csus4":    "suspended-fourth",
		"Cadd9":    "major",
		"C6":       "major-sixth",
		"Cm6":      "minor-sixth",
		"C6/9":     "major-sixth",
		"Cm6/9":    "minor-sixth",
		"C7":       "dominant",
		"Cmaj7":    "major-seventh",
		"Cm7":      "minor-seventh",
		"CmM7":     "major-minor",
		"Cdim7":    "diminished-seventh",
		"Co7":      "diminished-seventh",
		"Cm7b5":    "half-diminished",
		"Cmin7":    "half-diminished",
		"Caug7":    "augmented-seventh",
		"C7#5":     "augmented-seventh",
		"Cmaj7#5":  "major-seventh",
		"C7sus4":   "dominant",
		"C9":       "dominant-ninth",
		"Cmaj9":    "major-ninth",
		"Cm9":      "minor-ninth",
		"CmM9":     "major-minor",
		"C11":      "dominant-11th",
		"Cm11":     "minor-11th",
		"Cm11b5":   "minor-11th",
		"C13":      "dominant-13th",
		"Cmaj13":   "major-13th",
		"C13sus4":  "dominant-13th",
		"C7b9":     "dominant",
		"C7#9":     "dominant",
		"C7b9#5":   "dominant",
		"Cmaj7#11": "major-seventh",
		"C7alt":    "dominant",
		"C/E":      "major",
		"Am7/G":    "minor-seventh",
		"D/F#":     "major",
		"C6/9/G":   "major-sixth",
	}
	for tok, wantKind := range wantKinds {
		got, ok := byRaw[tok]
		if !ok {
			t.Fatalf("missing parsed chord %q in AST (total=%d)", tok, len(ast.Chords))
		}
		if got.kind != wantKind {
			t.Fatalf("chord %q: got kind=%q, want %q", tok, got.kind, wantKind)
		}
	}
	if byRaw["C/E"].bassStep != "E" || byRaw["C/E"].bassAlter != 0 {
		t.Fatalf("C/E bass mismatch: %+v", byRaw["C/E"])
	}
	if byRaw["Am7/G"].bassStep != "G" || byRaw["Am7/G"].bassAlter != 0 {
		t.Fatalf("Am7/G bass mismatch: %+v", byRaw["Am7/G"])
	}
	if byRaw["D/F#"].bassStep != "F" || byRaw["D/F#"].bassAlter != 1 {
		t.Fatalf("D/F# bass mismatch: %+v", byRaw["D/F#"])
	}
	if byRaw["C6/9/G"].quality != "6/9" || byRaw["C6/9/G"].bassStep != "G" {
		t.Fatalf("C6/9/G mismatch: %+v", byRaw["C6/9/G"])
	}

	// Verify MusicXML output emits <kind>, <bass>, and <degree> accurately
	tmpDir := t.TempDir()
	inPath := filepath.Join(tmpDir, "chords.tymp")
	outPath := filepath.Join(tmpDir, "chords.musicxml")
	if err := os.WriteFile(inPath, []byte(score), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.ExportMusicXML(ctx, inPath, outPath, false, false, false); err != nil {
		t.Fatalf("ExportMusicXML failed: %v", err)
	}
	xmlBytes, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	xmlStr := string(xmlBytes)
	for _, needle := range []string{
		"<kind>diminished-seventh</kind>",
		"<kind>half-diminished</kind>",
		"<kind>major-minor</kind>",
		"<kind>augmented-seventh</kind>",
		"<kind>power</kind>",
		"<kind>dominant-13th</kind>",
		"<bass><bass-step>E</bass-step></bass>",
		"<bass><bass-step>F</bass-step><bass-alter>1</bass-alter></bass>",
		"<degree><degree-value>9</degree-value><degree-alter>-1</degree-alter><degree-type>add</degree-type></degree>",
		"<degree><degree-value>11</degree-value><degree-alter>1</degree-alter><degree-type>add</degree-type></degree>",
	} {
		if !strings.Contains(xmlStr, needle) {
			t.Fatalf("MusicXML missing expected harmony element %q", needle)
		}
	}
}

func TestSlashBassTranspositionAndFullDim7RelativeVoicing(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	// 1) In |=D (movable-do chord follow), C/E transposes to D/F#!
	transScore := "Slash Transpose by Tester\n" +
		"instruments:PNO\n" +
		"{ |4/4 |=D |vb120 }||\n" +
		"chords ||C/E             \n" +
		"PNO >4 ||1   2   3   4   \n" +
		"}      ||\n"
	rawT, err := eng.ParseAST(ctx, transScore, false)
	if err != nil {
		t.Fatalf("ParseAST transpose failed: %v", err)
	}
	var astT struct {
		Chords []struct {
			Root      string  `json:"root"`
			Alter     int     `json:"alter"`
			BassStep  *string `json:"bassStep"`
			BassAlter int     `json:"bassAlter"`
		} `json:"chords"`
	}
	if err := json.Unmarshal(rawT, &astT); err != nil {
		t.Fatal(err)
	}
	if len(astT.Chords) != 1 || astT.Chords[0].Root != "D" || astT.Chords[0].BassStep == nil || *astT.Chords[0].BassStep != "F" || astT.Chords[0].BassAlter != 1 {
		t.Fatalf("expected C/E in |=D to transpose to D/F#, got %+v", astT.Chords)
	}

	// 2) Verify &r"1_3_5_7_" resolves Cdim7 slot 7 to 9 semitones (A/Bbb, MIDI % 12 == 9)
	//    while Cm7b5 slot 7 resolves to 10 semitones (Bb, MIDI % 12 == 10), and C/E slot 1 resolves to E!
	relScore := "Dim7 Voicing by Tester\n" +
		"instruments:PNO\n" +
		"{ |4/4 |=C |vb120 X&r\"1_3_5_7_\" }||\n" +
		"chords ||Cdim7   Cm7b5   C/E     \n" +
		"PNO >4 ||X       X       X       \n" +
		"}      ||\n"
	rawR, err := eng.ParseAST(ctx, relScore, false)
	if err != nil {
		t.Fatalf("ParseAST relative voicing failed: %v", err)
	}
	var astR struct {
		Voices []struct {
			Notes []struct {
				Col    int    `json:"col"`
				MIDI   int    `json:"midi"`
				Step   string `json:"step"`
				Alter  int    `json:"alter"`
				IsRest bool   `json:"isRest"`
			} `json:"notes"`
		} `json:"voices"`
	}
	if err := json.Unmarshal(rawR, &astR); err != nil {
		t.Fatal(err)
	}
	if len(astR.Voices) == 0 {
		t.Fatalf("expected voice notes")
	}
	notesByCol := make(map[int]int)
	for _, n := range astR.Voices[0].Notes {
		if !n.IsRest {
			notesByCol[n.Col] = n.MIDI % 12
		}
	}
	// Cdim7 at cols 0,1,2,3 (Wait: 1_3_5_7_ = 4 notes at cols 0, 2, 4, 6 -> slot 7 at col 6!)
	// Let's assert exact pitch classes for the 4 tones of Cdim7 (0,3,6,9) and Cm7b5 (0,3,6,10) and C/E bass E (4)
	var dim7Pcs, halfDimPcs, slashPcs []int
	for _, n := range astR.Voices[0].Notes {
		if n.IsRest {
			continue
		}
		pc := n.MIDI % 12
		switch {
		case n.Col < 8:
			dim7Pcs = append(dim7Pcs, pc)
		case n.Col < 16:
			halfDimPcs = append(halfDimPcs, pc)
		default:
			slashPcs = append(slashPcs, pc)
		}
	}
	if len(dim7Pcs) < 4 || dim7Pcs[3] != 9 {
		t.Fatalf("expected Cdim7 4th note (slot 7) to have pitch class 9 (bb7=full dim7), got pcs=%v", dim7Pcs)
	}
	if len(halfDimPcs) < 4 || halfDimPcs[3] != 10 {
		t.Fatalf("expected Cm7b5 4th note (slot 7) to have pitch class 10 (b7=half-dim7), got pcs=%v", halfDimPcs)
	}
	if len(slashPcs) < 1 || slashPcs[0] != 4 {
		t.Fatalf("expected C/E 1st note (slot 1) to have bass pitch class 4 (E), got pcs=%v", slashPcs)
	}
}

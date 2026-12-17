package engine_test

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/app"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
)

func TestEngineSvpJianpuAndPermissions(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()

	sample := "Demo Song by Tester\n{ |4/4 |=G |vb120 }||\nchords:||G       Em      C       D       \n  ||    '           \n>4||1   2   3   4   %12345  6   \n*l||\"你， 好！ 世 - 一二三四五 界\"\n}||\n"

	ctx := context.Background()
	raw, err := eng.ParseAST(ctx, sample, false)
	if err != nil {
		t.Fatalf("ParseAST failed: %v", err)
	}
	var ast struct {
		Voices []struct {
			Notes []struct {
				LyricSlot int     `json:"lyricSlot"`
				Lyric     *string `json:"lyric"`
				Octave    int     `json:"octave"`
			} `json:"notes"`
			AuxAbove []int `json:"auxAboveLines"`
		} `json:"voices"`
	}
	if err := json.Unmarshal(raw, &ast); err != nil || len(ast.Voices) != 1 {
		t.Fatalf("bad AST: err=%v voices=%d", err, len(ast.Voices))
	}
	if ast.Voices[0].Notes[0].LyricSlot != 0 || ast.Voices[0].Notes[1].Octave != 5 {
		t.Fatalf("unexpected note[0..1]: %+v", ast.Voices[0].Notes[:2])
	}

	// Pure C99 SV2 .svp exporter via thin Go wrapper (Decision D5)
	svpExp := sv2.NewExporter(eng)
	svpBytes, _, err := svpExp.ExportBytes(ctx, sample, sv2.ExportOptions{
		VocalsOnly: true, Language: "mandarin", AutoExpr: true, Seed: 77,
	})
	if err != nil {
		t.Fatalf("SVP C99 export failed: %v", err)
	}
	var svpDoc map[string]any
	if err := json.Unmarshal(svpBytes, &svpDoc); err != nil {
		t.Fatalf("invalid SVP JSON: %v", err)
	}
	if int(svpDoc["version"].(float64)) != 196 {
		t.Fatalf("expected version 196, got %v", svpDoc["version"])
	}
	// Bridge must reject missing/invalid confirm token
	bridgeDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(bridgeDir, "hb_inst1.json"), []byte(`{"instance_id":"inst1","label":"SV2","project_file":"demo.svp","online":true,"allow_eval":true}`), 0o644)
	bridge := sv2.NewBridgeClient(bridgeDir, svpExp)
	if _, err := bridge.ConfirmPush(ctx, "bogus-token"); err != sv2.ErrConfirmRequired {
		t.Fatalf("expected ErrConfirmRequired, got %v", err)
	}
	plan, err := bridge.PreparePush(ctx, sample, sv2.ExportOptions{VocalsOnly: true}, "inst1", "demo.svp", nil)
	if err != nil || plan.ConfirmToken == "" {
		t.Fatalf("PreparePush failed: %v", err)
	}
	lua := sv2.BuildSafeLua(plan)
	if !strings.Contains(lua, "WRONG_SV2_INSTANCE") || !strings.Contains(lua, "removeMeasureMark(0)") {
		t.Fatalf("Lua safety guard missing: %s", lua)
	}

	// Jianpu SVG engraver produces valid XML
	jp, err := jianpu.RenderSVG(raw, jianpu.Options{MeasuresPerRow: 4, ShowChords: true, ShowLyrics: true})
	if err != nil || len(jp.Pages) == 0 {
		t.Fatalf("jianpu RenderSVG failed: %v", err)
	}
	var xchk any
	if err := xml.Unmarshal([]byte(jp.Pages[0]), &xchk); err != nil {
		t.Fatalf("invalid jianpu SVG XML: %v", err)
	}

	// Pure Go SMF fallback
	smf, err := converter.BuildSMFFromAST(raw)
	if err != nil || len(smf) < 20 || string(smf[:4]) != "MThd" {
		t.Fatalf("invalid SMF output: err=%v len=%d", err, len(smf))
	}

	// AI 4-tier permission argument validation
	cfgNoFull := ai.Config{AllowAIFullAccess: false}
	cfgFull := ai.Config{AllowAIFullAccess: true}
	if _, err := ai.BuildAgyArgs(ai.ChatRequest{Permission: ai.PermHostUnrestricted, HasValidElevationToken: true}, cfgNoFull, ""); err != ai.ErrFullAccessDisabled {
		t.Fatalf("expected ErrFullAccessDisabled, got %v", err)
	}
	if _, err := ai.BuildAgyArgs(ai.ChatRequest{Permission: ai.PermHostUnrestricted, HasValidElevationToken: false}, cfgFull, ""); err != ai.ErrElevationRequired {
		t.Fatalf("expected ErrElevationRequired, got %v", err)
	}
	aFull, err := ai.BuildAgyArgs(ai.ChatRequest{Permission: ai.PermHostUnrestricted, HasValidElevationToken: true}, cfgFull, "")
	if err != nil || !strings.Contains(strings.Join(aFull, " "), "--dangerously-skip-permissions") || strings.Contains(strings.Join(aFull, " "), "--sandbox") {
		t.Fatalf("unexpected full-access args: %v err=%v", aFull, err)
	}
	for _, tok := range aFull {
		if tok == "-p" || tok == "--print" {
			t.Fatalf("BuildAgyArgs must NOT pass bare -p/--print with --input-format stream-json, got: %v", aFull)
		}
	}
	aWs, err := ai.BuildAgyArgs(ai.ChatRequest{Permission: ai.PermWorkspaceAuto}, cfgNoFull, "")
	if err != nil || !strings.Contains(strings.Join(aWs, " "), "--mode auto --sandbox") || !strings.Contains(strings.Join(aWs, " "), "--input-format stream-json --output-format stream-json") {
		t.Fatalf("unexpected workspace-auto args: %v err=%v", aWs, err)
	}
}

func TestEmptyVoiceSlotsToolsAndImportGuards(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	// 1) Newly generated empty score MUST expose Melody + Harmony + Piano empty slots in JSON-AST
	newTxt := engine.GenerateNewScore(engine.NewScoreSpec{
		Title: "圈", Author: "Tester", Key: "C", Beats: 6, BeatType: 8, Tempo: 112,
		Accu: 4, Measures: 8, Harmonies: 1, MelodyOct: 4,
		Instruments: []engine.NewInstSpec{{ID: "PNO", Name: "Acoustic Grand Piano", Program: 1, Octave: 4}},
	})
	raw, err := eng.ParseAST(ctx, newTxt, false)
	if err != nil {
		t.Fatalf("ParseAST on new score failed: %v", err)
	}
	var ast struct {
		Groups []struct {
			Index           int `json:"index"`
			HeadLine        int `json:"headLine"`
			TailLine        int `json:"tailLine"`
			AccompSplitLine int `json:"accompSplitLine"`
		} `json:"groups"`
		Voices []struct {
			Index      int   `json:"index"`
			Line       int   `json:"line"`
			IsMelody   bool  `json:"isMelody"`
			IsHarmony  bool  `json:"isHarmony"`
			IsAccomp   bool  `json:"isAccomp"`
			IsEmpty    bool  `json:"isEmpty"`
			AuxAbove   []int `json:"auxAboveLines"`
			AuxBelow   []int `json:"auxBelowLines"`
			LyricLines []int `json:"lyricLines"`
		} `json:"voices"`
	}
	if err := json.Unmarshal(raw, &ast); err != nil {
		t.Fatalf("invalid AST JSON: %v", err)
	}
	if len(ast.Voices) != 3 {
		t.Fatalf("expected 3 empty voice slots (melody+harmony+PNO), got %d: %+v", len(ast.Voices), ast.Voices)
	}
	if !ast.Voices[0].IsMelody || !ast.Voices[0].IsEmpty || len(ast.Voices[0].AuxAbove) != 1 || len(ast.Voices[0].AuxBelow) != 1 || len(ast.Voices[0].LyricLines) != 1 {
		t.Fatalf("expected 4-row melody slot (1 above + 1 below + 1 lyric), got %+v", ast.Voices[0])
	}
	if !ast.Voices[1].IsHarmony || len(ast.Voices[1].AuxAbove) != 1 || len(ast.Voices[1].AuxBelow) != 1 || len(ast.Voices[1].LyricLines) != 1 {
		t.Fatalf("expected 4-row harmony slot (1 above + 1 below + 1 lyric), got %+v", ast.Voices[1])
	}
	if !ast.Voices[2].IsAccomp || len(ast.Voices[2].AuxAbove) != 1 || len(ast.Voices[2].AuxBelow) != 1 {
		t.Fatalf("expected sole accomp slot with 1 above + 1 below, got %+v", ast.Voices[2])
	}

	// 2) tympTools add-group must NOT duplicate (-PNO- across all 3 rows, and all 4 subcommands must succeed
	gTxt, _, err := eng.RunToolOnText(ctx, newTxt, "add-group")
	if err != nil {
		t.Fatalf("add-group failed: %v", err)
	}
	if cnt := strings.Count(gTxt, "(-PNO-"); cnt != 1 {
		t.Fatalf("expected exactly 1 (-PNO- line in added group, got %d:\n%s", cnt, gTxt)
	}
	if _, _, err := eng.RunToolOnText(ctx, newTxt, "remeter", "1", "3/4"); err != nil {
		t.Fatalf("remeter failed: %v", err)
	}
	if _, _, err := eng.RunToolOnText(ctx, newTxt, "add-accomp", "18", "-id", "STR", "-name", "String Ensemble 1", "-oct", "4"); err != nil {
		t.Fatalf("add-accomp failed: %v", err)
	}
	if _, _, err := eng.RunToolOnText(ctx, newTxt, "add-harmony", "14", "-melody", "-oct", "5"); err != nil {
		t.Fatalf("add-harmony -melody failed: %v", err)
	}

	// 3) ImportLocalFile rejects 0-byte files and imports non-empty scores cleanly
	ws := t.TempDir()
	svc, err := app.NewService(app.Options{WorkspaceDir: ws, CoreDir: testCoreDir(), IsDesktop: true})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	defer svc.Close()

	zeroF := filepath.Join(t.TempDir(), "empty.txt")
	_ = os.WriteFile(zeroF, nil, 0o644)
	if _, err := svc.ImportLocalFile(ctx, zeroF, "", ""); err == nil {
		t.Fatalf("expected 0-byte ImportLocalFile rejection")
	}
	goodF := filepath.Join(t.TempDir(), "测试&曲.txt")
	_ = os.WriteFile(goodF, []byte(newTxt), 0o644)
	imp, err := svc.ImportLocalFile(ctx, goodF, "", "")
	if err != nil || imp.File.Content != newTxt {
		t.Fatalf("ImportLocalFile failed: err=%v len=%d", err, len(imp.File.Content))
	}
}

func TestTupletHardCutoffSrcColAuxAndJianpuAccidental(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	type astNote struct {
		Col      int      `json:"col"`
		SrcCol   int      `json:"srcCol"`
		Dur      int      `json:"dur"`
		Step     string   `json:"step"`
		Alter    int      `json:"alter"`
		Degree   int      `json:"degree"`
		TmActual int      `json:"tmActual"`
		TmNormal int      `json:"tmNormal"`
		TieStart bool     `json:"tieStart"`
		TieStop  bool     `json:"tieStop"`
		AuxMarks []string `json:"auxMarks"`
	}
	parseNotes := func(score string) ([]astNote, json.RawMessage) {
		t.Helper()
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST failed: %v", err)
		}
		var doc struct {
			Voices []struct {
				Notes []astNote `json:"notes"`
			} `json:"voices"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Voices) == 0 {
			t.Fatalf("bad AST: err=%v voices=%d", err, len(doc.Voices))
		}
		return doc.Voices[0].Notes, raw
	}

	// 1) Strict 8-slot hard ceiling on %17-6-543-: first 8 cols = 5-tuplet (1,7-,6-,5,4), col 8 '3-' detached
	n5, _ := parseNotes("T by A\n{ |4/4 |=C |vb120 }||\n  ||                \n>4||%17-6-543-      1\n}||\n")
	if len(n5) < 6 {
		t.Fatalf("expected >=6 notes for %%17-6-543-, got %d: %+v", len(n5), n5)
	}
	wantSrc := []int{1, 2, 4, 6, 7}
	for i := 0; i < 5; i++ {
		if n5[i].TmActual != 5 || n5[i].TmNormal != 4 || n5[i].SrcCol != wantSrc[i] {
			t.Fatalf("5-tuplet note[%d] mismatch: %+v (want tm=5/4 srcCol=%d)", i, n5[i], wantSrc[i])
		}
	}
	if n5[5].Col != 8 || n5[5].SrcCol != 8 || n5[5].TmActual != 0 || n5[5].Degree != 3 || n5[5].Alter != -1 {
		t.Fatalf("9th-slot 3- should detach at col 8 as Eb: got %+v", n5[5])
	}

	// 2) %123456789 -> 7-tuplet (1..7) + detached '8' at col 8; %123456 -> 6-tuplet
	n7, _ := parseNotes("T by A\n{ |4/4 |=C |vb120 }||\n>4||%123456789       \n}||\n")
	if len(n7) < 8 || n7[0].TmActual != 7 || n7[6].TmActual != 7 || n7[7].Col != 8 || n7[7].TmActual != 0 {
		t.Fatalf("7-tuplet hard cutoff mismatch: %+v", n7)
	}
	n6, raw6 := parseNotes("T by A\n{ |4/4 |=C |vb120 }||\n>4||%123456 0        \n}||\n")
	if len(n6) != 7 || n6[0].TmActual != 3 || n6[0].TmNormal != 2 || n6[5].SrcCol != 6 || n6[6].Col != 8 || n6[6].TmActual != 0 {
		t.Fatalf("6-tuplet mismatch: %+v", n6)
	}
	jp6, err6 := jianpu.RenderSVG(raw6, jianpu.Options{MeasuresPerRow: 4, ShowChords: false, ShowLyrics: false})
	if err6 != nil || len(jp6.Pages) == 0 || !strings.Contains(jp6.Pages[0], `font-style="italic" fill="#374151">6</text>`) {
		t.Fatalf("6-tuplet Jianpu SVG should display sextuplet numeral 6: err=%v", err6)
	}

	// 3) Strict 4-slot hard cutoff for <5 notes: %4321 and %2+34
	n3, _ := parseNotes("T by A\n{ |4/4 |=C |vb120 }||\n>4||%4321            \n}||\n")
	if len(n3) != 4 || n3[2].TmActual != 3 || n3[3].Col != 4 || n3[3].TmActual != 0 {
		t.Fatalf("%%4321 4-slot cutoff mismatch: %+v", n3)
	}
	n3s, _ := parseNotes("T by A\n{ |4/4 |=C |vb120 }||\n>4||%2+34            \n}||\n")
	if len(n3s) != 3 || n3s[0].SrcCol != 1 || n3s[1].SrcCol != 3 || n3s[2].Col != 4 || n3s[2].TmActual != 0 {
		t.Fatalf("%%2+34 4-slot cutoff mismatch: %+v", n3s)
	}

	// 4) Exact srcCol aux targeting inside tuplet with inline suffix (%17-654, aux '-' at col 4 hits '6', NOT '5')
	nAux, _ := parseNotes("T by A\n{ |4/4 |=C |vb120 }||\n  ||    -           \n>4||%17-654         \n}||\n")
	if len(nAux) < 5 || nAux[2].Degree != 6 || nAux[2].Alter != -1 || nAux[3].Degree != 5 || nAux[3].Alter != 0 {
		t.Fatalf("aux '-' at col 4 should flatten 6 without touching 5: %+v", nAux)
	}

	// 5) Synthetic tie extension inherits aux accidental (%156    1 with aux '-' at col 3)
	nTie, _ := parseNotes("T by A\n{ |4/4 |=C |vb120 }||\n  ||   -            \n>4||%156    1       \n}||\n")
	if len(nTie) < 4 || !nTie[2].TieStart || nTie[2].Alter != -1 || !nTie[3].TieStop || nTie[3].SrcCol != -1 || nTie[3].Alter != -1 {
		t.Fatalf("synthetic tie extension must inherit Ab (-1): %+v", nTie)
	}

	// 6) Below-aux single symbol \-\ aligned under 6
	nBelow, _ := parseNotes("T by A\n{ |4/4 |=C |vb120 }||\n>4||6   5           \n  ||\\-\\             \n}||\n")
	if len(nBelow) < 2 || nBelow[0].Alter != -1 || nBelow[1].Alter != 0 {
		t.Fatalf("below-aux \\-\\ should hit col 0 note 6: %+v", nBelow)
	}

	// 7) Key of A major (|=A): aux '-' on 6 inside %654 produces F natural (alter=0) and Jianpu SVG renders '♭' (not '♮') + tuplet bracket
	nA, rawA := parseNotes("A Major Test by T\n{ |4/4 |=A |vb120 }||\n  || -              \n>4||%6543           \n}||\n")
	if len(nA) < 4 || nA[0].Step != "F" || nA[0].Alter != 0 || nA[0].SrcCol != 1 {
		t.Fatalf("A-major 6 with aux '-' expected F natural (alter=0, srcCol=1): %+v", nA)
	}
	jp, err := jianpu.RenderSVG(rawA, jianpu.Options{MeasuresPerRow: 4, ShowChords: false, ShowLyrics: false})
	if err != nil || len(jp.Pages) == 0 {
		t.Fatalf("jianpu.RenderSVG failed: %v", err)
	}
	svg := jp.Pages[0]
	var xchk any
	if err := xml.Unmarshal([]byte(svg), &xchk); err != nil {
		t.Fatalf("invalid Jianpu SVG XML: %v", err)
	}
	if !strings.Contains(svg, "♭") || strings.Contains(svg, "♮") {
		t.Fatalf("A-major 6- in Jianpu SVG should render '♭' (movable-do), not '♮':\n%s", svg)
	}
	if !strings.Contains(svg, `font-style="italic" fill="#374151">3</text>`) {
		t.Fatalf("Jianpu SVG missing tuplet numeral '3' bracket:\n%s", svg)
	}
}

func TestBelowAuxRowDecouplingCopyAndExtraAboveAux(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	type astVoice struct {
		Line       int   `json:"line"`
		IsEmpty    bool  `json:"isEmpty"`
		AuxAbove   []int `json:"auxAboveLines"`
		AuxBelow   []int `json:"auxBelowLines"`
		LyricLines []int `json:"lyricLines"`
		Notes      []struct {
			Col      int      `json:"col"`
			Step     string   `json:"step"`
			Alter    int      `json:"alter"`
			Octave   int      `json:"octave"`
			Lyric    *string  `json:"lyric"`
			AuxMarks []string `json:"auxMarks"`
		} `json:"notes"`
	}
	parseVoices := func(score string) []astVoice {
		t.Helper()
		raw, err := eng.ParseAST(ctx, score, false)
		if err != nil {
			t.Fatalf("ParseAST failed: %v", err)
		}
		var doc struct {
			Voices []astVoice `json:"voices"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("bad AST: %v", err)
		}
		return doc.Voices
	}

	// 1) 4-row vocal (above=' + numeric=6 5 4 + below=- + /*lyrics*/) + @l4 copy + blank below-aux on harmony
	score := strings.Join([]string{
		"Dual Aux by QA",
		"{ |4/4 |=C |vb120 }||",
		"                  ||'               ",
		">4                ||6   5   4       ",
		"                  ||-               ",
		"/*lyrics*/        ||啊  哦  额      ",
		"                  ||                ",
		"[/*Harmony*/ >4   ||@l4             ",
		"                  ||                ",
		"/*lyrics*/        ||                ",
		"}||",
		"",
	}, "\n")
	vs := parseVoices(score)
	if len(vs) != 2 {
		t.Fatalf("expected exactly 2 voices (no phantom empty slot), got %d: %+v", len(vs), vs)
	}
	if len(vs[0].AuxAbove) != 1 || vs[0].AuxAbove[0] != 3 || len(vs[0].AuxBelow) != 1 || vs[0].AuxBelow[0] != 5 || len(vs[0].LyricLines) != 1 || vs[0].LyricLines[0] != 6 {
		t.Fatalf("melody aux/lyric lines mismatch: %+v", vs[0])
	}
	n0 := vs[0].Notes[0]
	if n0.Step != "A" || n0.Alter != -1 || n0.Octave != 5 || n0.Lyric == nil || *n0.Lyric != "啊" {
		t.Fatalf("expected Ab5 with lyric '啊' from above ' + below -, got %+v", n0)
	}
	// @l4 harmony copies BOTH above ' and below -, and registers blank below-aux L9
	if len(vs[1].AuxBelow) != 1 || vs[1].AuxBelow[0] != 9 {
		t.Fatalf("expected blank below-aux L9 registered on harmony: %+v", vs[1])
	}
	hn0 := vs[1].Notes[0]
	if hn0.Step != "A" || hn0.Alter != -1 || hn0.Octave != 5 {
		t.Fatalf("@l4 harmony must copy both above ' and bare below -, got %+v", hn0)
	}

	// 2) Stacked above-aux rows between TWO lyricless voices MUST still belong to the voice BELOW (107-file corpus safety!)
	stacked := strings.Join([]string{
		"Stacked Above by QA",
		"{ |4/4 |=C |vb120 }||",
		"                  ||                ",
		">4                ||1   2   3       ",
		"                  ||'               ",
		"                  ||-               ",
		"[/*Harmony*/ >4   ||6   5   4       ",
		"}||",
		"",
	}, "\n")
	sv := parseVoices(stacked)
	if len(sv) != 2 {
		t.Fatalf("expected 2 voices, got %d", len(sv))
	}
	if sv[0].Notes[0].Alter != 0 || sv[0].Notes[0].Octave != 4 || len(sv[0].AuxBelow) != 0 {
		t.Fatalf("lyricless upper voice must NOT steal stacked above-aux from lower voice: %+v", sv[0])
	}
	if len(sv[1].AuxAbove) != 2 || sv[1].Notes[0].Alter != -1 || sv[1].Notes[0].Octave != 5 {
		t.Fatalf("lower voice must receive BOTH stacked above-aux rows (' and -): %+v", sv[1])
	}

	// 3) Extensible AboveAuxRows=2 template + tympTools add-harmony -above 2 & add-group -above 2
	txt2 := engine.GenerateNewScore(engine.NewScoreSpec{
		Title: "Two Above", Author: "QA", Key: "C", Beats: 4, BeatType: 4, Tempo: 120,
		Measures: 4, Harmonies: 1, MelodyOct: 4, AboveAuxRows: 2,
		Instruments: []engine.NewInstSpec{{ID: "PNO", Name: "Piano", Program: 1, Octave: 4}},
	})
	v2 := parseVoices(txt2)
	if len(v2) != 3 || len(v2[0].AuxAbove) != 2 || len(v2[0].AuxBelow) != 1 || len(v2[1].AuxAbove) != 2 || len(v2[1].AuxBelow) != 1 {
		t.Fatalf("AboveAuxRows=2 should yield 2 above + 1 below on vocal voices: %+v", v2)
	}
	addedH, _, err := eng.RunToolOnText(ctx, txt2, "add-harmony", "11", "-above", "2")
	if err != nil {
		t.Fatalf("add-harmony -above 2 failed: %v", err)
	}
	vh := parseVoices(addedH)
	if len(vh) != 4 || len(vh[1].AuxAbove) != 2 || len(vh[1].AuxBelow) != 1 || len(vh[2].AuxAbove) != 2 || len(vh[2].AuxBelow) != 1 {
		t.Fatalf("add-harmony -above 2 expected 2 above + 1 below on both harmonies: %+v", vh)
	}
	addedG, _, err := eng.RunToolOnText(ctx, txt2, "add-group", "-above", "2")
	if err != nil {
		t.Fatalf("add-group -above 2 failed: %v", err)
	}
	vg := parseVoices(addedG)
	if len(vg) < 6 {
		t.Fatalf("add-group -above 2 expected >=6 empty slots across 2 groups, got %d", len(vg))
	}
}

func TestV11TwoMeasureMaxNoteSustain(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	// 1) 4/4 (mcols=16): note at C0 followed by next note at C64 (4 measures gap) -> capped at 32 cols!
	//    Also verify rest '0' spanning 4 measures (64 cols) & looping mark 'X' spanning 4 measures are NOT truncated!
	//    And single-shot mark 'R' spanning 4 measures IS capped at 32 cols; %123 tuplet extn is also capped!
	pad63 := strings.Repeat(" ", 63)
	score44 := strings.Join([]string{
		"Two Measure Cap by QA",
		"{ |4/4 |=C |vb120 }|| X&r\"1_3_5_3_\" R&r\"{135}\"",
		"chords:            ||C",
		"/*LV*/ >4          ||1" + pad63 + "2",
		"/*H1*/ >4          ||0" + pad63 + "3",
		"/*H2*/ >4          ||%123" + strings.Repeat(" ", 60) + "4",
		"*PNO1<Piano$1 >4   ||X" + pad63 + "5",
		"*PAD1<Pad$89 >4    ||R" + pad63 + "6",
		"}||",
		"",
	}, "\n")

	raw, err := eng.ParseAST(ctx, score44, false)
	if err != nil {
		t.Fatalf("ParseAST 4/4 failed: %v", err)
	}
	var ast struct {
		Voices []struct {
			ID    string `json:"id"`
			Notes []struct {
				Col     int  `json:"col"`
				Dur     int  `json:"dur"`
				IsRest  bool `json:"isRest"`
				IsChord bool `json:"isChord"`
				TieStop bool `json:"tieStop"`
			} `json:"notes"`
		} `json:"voices"`
	}
	if err := json.Unmarshal(raw, &ast); err != nil {
		t.Fatalf("invalid AST JSON: %v", err)
	}
	if len(ast.Voices) != 5 {
		t.Fatalf("expected 5 voices, got %d", len(ast.Voices))
	}
	// Voice 0 (LV): note at C0 capped at 32 (2 full 4/4 measures), not 64
	if ast.Voices[0].Notes[0].Dur != 32 {
		t.Fatalf("4/4 single note dur = %d, want 32 (2 full measures)", ast.Voices[0].Notes[0].Dur)
	}
	// Voice 1 (H1): rest '0' at C0 must remain 64 (rests are NOT capped!)
	if !ast.Voices[1].Notes[0].IsRest || ast.Voices[1].Notes[0].Dur != 64 {
		t.Fatalf("4/4 rest must NOT be capped, got %+v", ast.Voices[1].Notes[0])
	}
	// Voice 2 (H2): %123 tuplet last note extension piece must be capped (<= 31 cols so total <= 32)
	var extDur int
	for _, n := range ast.Voices[2].Notes {
		if n.Col == 4 && n.TieStop {
			extDur = n.Dur
		}
	}
	if extDur <= 0 || extDur > 31 {
		t.Fatalf("%%123 tuplet extn dur = %d, want in [1..31] (capped at 2 full measures)", extDur)
	}
	// Voice 3 (PNO1): looping mark X across 64 cols emits 8 notes (every 8 cols across all 4 measures)
	if len(ast.Voices[3].Notes) < 10 {
		t.Fatalf("looping mark X must keep full 4-measure span, got only %d notes", len(ast.Voices[3].Notes))
	}
	// Voice 4 (PAD1): single-shot chord mark R at C0 capped at 32 cols
	if ast.Voices[4].Notes[0].Dur != 32 {
		t.Fatalf("single-shot mark R dur = %d, want 32", ast.Voices[4].Notes[0].Dur)
	}

	// Verify MusicXML export automatically inserts <rest> for the capped gap and has valid measure durations
	tmp := t.TempDir()
	srcPath := filepath.Join(tmp, "cap44.tymp")
	xmlPath := filepath.Join(tmp, "cap44.musicxml")
	if err := os.WriteFile(srcPath, []byte(score44), 0o644); err != nil {
		t.Fatalf("write failed: %v", err)
	}
	if _, err := eng.ExportMusicXML(ctx, srcPath, xmlPath, false, false, false); err != nil {
		t.Fatalf("ExportMusicXML failed: %v", err)
	}
	xmlData, err := os.ReadFile(xmlPath)
	if err != nil {
		t.Fatalf("read xml failed: %v", err)
	}
	if !strings.Contains(string(xmlData), "<rest") {
		t.Fatalf("expected MusicXML to emit automatic <rest> for gap after 2-measure sustain cap")
	}

	// 2) 3/4 (mcols=12): max sustain = 24 cols; mid-score 4/4 (M1=16) -> |3/4 at C16 (M2=12, M3=12):
	//    note at C0 -> 16 + 12 = 28 cols; note at C8 (off=8 in 4/4) -> 8 + 12 + 6 = 26 cols!
	score34 := strings.Join([]string{
		"Meter Cap by QA",
		"{ |3/4 |=C |vb120 }||",
		"/*LV*/ >4          ||1" + strings.Repeat(" ", 47) + "2",
		"}||",
		"",
	}, "\n")
	raw34, err := eng.ParseAST(ctx, score34, false)
	if err != nil {
		t.Fatalf("ParseAST 3/4 failed: %v", err)
	}
	var ast34 struct {
		Voices []struct {
			Notes []struct {
				Dur int `json:"dur"`
			} `json:"notes"`
		} `json:"voices"`
	}
	if err := json.Unmarshal(raw34, &ast34); err != nil {
		t.Fatalf("unmarshal 3/4 failed: %v", err)
	}
	if ast34.Voices[0].Notes[0].Dur != 24 {
		t.Fatalf("3/4 single note dur = %d, want 24 (2 full 3/4 measures)", ast34.Voices[0].Notes[0].Dur)
	}

	scoreMix := strings.Join([]string{
		"Mix Meter Cap by QA",
		"{ |4/4 |=C |vb120 }||" + strings.Repeat(" ", 16) + "|3/4",
		"/*LV*/ >4          ||1" + strings.Repeat(" ", 51) + "2",
		"/*H1*/ >4          ||" + strings.Repeat(" ", 8) + "3" + strings.Repeat(" ", 43) + "4",
		"}||",
		"",
	}, "\n")
	rawMix, err := eng.ParseAST(ctx, scoreMix, false)
	if err != nil {
		t.Fatalf("ParseAST mix meter failed: %v", err)
	}
	var astMix struct {
		Voices []struct {
			Notes []struct {
				Dur int `json:"dur"`
			} `json:"notes"`
		} `json:"voices"`
	}
	if err := json.Unmarshal(rawMix, &astMix); err != nil {
		t.Fatalf("unmarshal mix meter failed: %v", err)
	}
	if astMix.Voices[0].Notes[0].Dur != 28 {
		t.Fatalf("4/4->3/4 note at C0 dur = %d, want 28 (16+12)", astMix.Voices[0].Notes[0].Dur)
	}
	if astMix.Voices[1].Notes[0].Dur != 26 {
		t.Fatalf("4/4->3/4 note at C8 dur = %d, want 26 (8+12+6)", astMix.Voices[1].Notes[0].Dur)
	}
}

func TestV11ContiguousPipeDirectivesWithoutSpaces(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	// Contiguous | directives with NO spaces in:
	// - group head { |4/4|=G|vb132|s7 }
	// - group head music: |7/8|vb144|s8 (starting at col 16)
	// - chord row: Am|3/4|vb96|s5 (starting at col 30 -> |3/4 at col 32, |vb96 at col 36, |s5 at col 41)
	// - aux row: |mp|vb128|@[3-6-]|>5|s7 (letters flanking '|' must NOT drop |vb128!)
	// - lyric row: *l|"一二三"|mf|rit.
	// - group tail: }|s3|vr
	score := strings.Join([]string{
		"Contiguous Pipe by QA",
		"{ |4/4|=G|vb132|s7 }||" + strings.Repeat(" ", 16) + "|7/8|vb144|s8",
		"chords:             ||C               " + strings.Repeat(" ", 14) + "Am|3/4|vb96|s5",
		"                    |||mp|vb128|@[3-6-]|>5|s7",
		"/*LV*/ >4           ||1   2   3   4   5   6   7   1   2   3",
		"/*lyrics*/          ||*l|\"一二三四五六七八九十\"|mf|rit.",
		"}|s3|vr             ||",
		"",
	}, "\n")

	raw, err := eng.ParseAST(ctx, score, false)
	if err != nil {
		t.Fatalf("ParseAST contiguous pipe failed: %v", err)
	}
	var ast struct {
		TimeSegs []struct {
			StartCol int     `json:"startCol"`
			Beats    int     `json:"beats"`
			BeatType int     `json:"beatType"`
			Fifths   int     `json:"fifths"`
			Tempo    float64 `json:"tempo"`
		} `json:"timeSegs"`
		Directions []struct {
			Col   int     `json:"col"`
			Kind  string  `json:"kind"`
			Text  string  `json:"text"`
			Tempo float64 `json:"tempo"`
			Level int     `json:"level"`
		} `json:"directions"`
		Voices []struct {
			Notes []struct {
				Col    int    `json:"col"`
				Step   string `json:"step"`
				Alter  int    `json:"alter"`
				Octave int    `json:"octave"`
				Degree int    `json:"degree"`
			} `json:"notes"`
		} `json:"voices"`
	}
	if err := json.Unmarshal(raw, &ast); err != nil {
		t.Fatalf("unmarshal AST failed: %v", err)
	}

	// Verify group head { |4/4|=G|vb132|s7 } parsed all 4 contiguous tokens!
	if len(ast.TimeSegs) < 3 {
		t.Fatalf("expected >= 3 timeSegs (4/4, 7/8, 3/4), got %d: %+v", len(ast.TimeSegs), ast.TimeSegs)
	}
	s0 := ast.TimeSegs[0]
	if s0.Beats != 4 || s0.BeatType != 4 || s0.Fifths != 1 || s0.Tempo != 132 {
		t.Fatalf("group head contiguous |4/4|=G|vb132 mismatch: got %+v", s0)
	}
	// Verify mid-score |7/8 at col 16 and |3/4 at col 32
	if ast.TimeSegs[1].StartCol != 16 || ast.TimeSegs[1].Beats != 7 || ast.TimeSegs[1].BeatType != 8 {
		t.Fatalf("expected |7/8 at col 16, got %+v", ast.TimeSegs[1])
	}
	if ast.TimeSegs[2].StartCol != 32 || ast.TimeSegs[2].Beats != 3 || ast.TimeSegs[2].BeatType != 4 {
		t.Fatalf("expected |3/4 at col 32, got %+v", ast.TimeSegs[2])
	}

	// Verify directions include contiguous |vb144@20, |vb96@36, |vb128@3 (from |mp|vb128!), |mf, |rit., |s3, |vr
	hasTempo := func(col int, bpm float64) bool {
		for _, d := range ast.Directions {
			if d.Kind == "tempo" && d.Col == col && d.Tempo == bpm {
				return true
			}
		}
		return false
	}
	hasDyn := func(col int, lvl int) bool {
		for _, d := range ast.Directions {
			if d.Kind == "dynamic" && d.Col == col && d.Level == lvl {
				return true
			}
		}
		return false
	}
	hasWord := func(txt string) bool {
		for _, d := range ast.Directions {
			if d.Kind == "words" && d.Text == txt {
				return true
			}
		}
		return false
	}
	if !hasTempo(20, 144) {
		t.Fatalf("missing contiguous |vb144@20 from |7/8|vb144|s8; dirs=%+v", ast.Directions)
	}
	if !hasTempo(36, 96) {
		t.Fatalf("missing contiguous |vb96@36 from Am|3/4|vb96|s5; dirs=%+v", ast.Directions)
	}
	if !hasTempo(3, 128) {
		t.Fatalf("missing contiguous |vb128@3 from |mp|vb128|... (flanked_by_letters regression!); dirs=%+v", ast.Directions)
	}
	if !hasDyn(0, 7) || !hasDyn(26, 8) || !hasDyn(0, 5) || !hasDyn(0, 3) {
		t.Fatalf("missing contiguous dynamic levels (s7@0, s8@26, mp@0, s3@0); dirs=%+v", ast.Directions)
	}
	if !hasWord("rit.") || !hasWord("A tempo") {
		t.Fatalf("missing contiguous |rit. or |vr ('A tempo'); dirs=%+v", ast.Directions)
	}

	// Verify aux row |@[3-6-] and |>5| inside |mp|vb128|@[3-6-]|>5|s7 affected notes at col >= 16:
	// In G major: degree 3 = B (with 3- -> Bb, alter=-1), degree 6 = E (with 6- -> Eb, alter=-1), |>5| sets octave 5!
	if len(ast.Voices) != 1 || len(ast.Voices[0].Notes) < 7 {
		t.Fatalf("unexpected voices/notes: %+v", ast.Voices)
	}
	nAt20 := ast.Voices[0].Notes[5] // degree 6 at col 20 (after |@[3-6-] at col 9 and |>5| at col 17)
	if nAt20.Degree != 6 || nAt20.Step != "E" || nAt20.Alter != -1 || nAt20.Octave != 5 {
		t.Fatalf("expected contiguous |@[3-6-]|>5| to make degree 6 at C20 Eb5, got %+v", nAt20)
	}

	// Verify tympTools remeter cleanly replaces |4/4 inside contiguous { |4/4|=G|vb132|s7 }||
	remetered, _, err := eng.RunToolOnText(ctx, score, "remeter", "1", "3/4")
	if err != nil {
		t.Fatalf("tympTools remeter on contiguous pipe head failed: %v", err)
	}
	if !strings.Contains(remetered, "|3/4|=G|vb132|s7") {
		t.Fatalf("expected remeter to preserve contiguous |=G|vb132|s7, got:\n%s", remetered)
	}
}

func TestTempoVbPreservedAfterMeterChangeAndOutOfOrderSvp(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	padTo := func(base string, items []struct {
		col int
		tok string
	}) string {
		var sb strings.Builder
		for _, it := range items {
			if sb.Len() < it.col {
				sb.WriteString(strings.Repeat(" ", it.col-sb.Len()))
			}
			sb.WriteString(it.tok)
		}
		return base + sb.String()
	}

	// Decode Track 0 0xFF 0x51 0x03 tempo events from SMF Type 1
	parseSMFTempos := func(smf []byte) [][2]int {
		if len(smf) < 22 || string(smf[14:18]) != "MTrk" {
			t.Fatalf("invalid SMF header/track0: len=%d", len(smf))
		}
		trkLen := (int(smf[18]) << 24) | (int(smf[19]) << 16) | (int(smf[20]) << 8) | int(smf[21])
		pos, end := 22, 22+trkLen
		readVLQ := func() int {
			v := 0
			for pos < end {
				b := smf[pos]
				pos++
				v = (v << 7) | int(b&0x7F)
				if b&0x80 == 0 {
					break
				}
			}
			return v
		}
		tick := 0
		var out [][2]int
		for pos < end {
			tick += readVLQ()
			if pos >= end {
				break
			}
			st := smf[pos]
			pos++
			if st == 0xFF {
				mtype := smf[pos]
				pos++
				mlen := readVLQ()
				if mtype == 0x51 && mlen == 3 {
					uspq := (int(smf[pos]) << 16) | (int(smf[pos+1]) << 8) | int(smf[pos+2])
					bpm := (60_000_000 + uspq/2) / uspq
					out = append(out, [2]int{tick, bpm})
				}
				pos += mlen
			} else {
				break
			}
		}
		return out
	}

	extractPerMinutes := func(xmlStr string) []string {
		var res []string
		rest := xmlStr
		for {
			i := strings.Index(rest, "<per-minute>")
			if i < 0 {
				break
			}
			rest = rest[i+len("<per-minute>"):]
			j := strings.Index(rest, "</per-minute>")
			if j < 0 {
				break
			}
			res = append(res, rest[:j])
			rest = rest[j+len("</per-minute>"):]
		}
		return res
	}

	// Case A: Mid-score meter changes after |vb80, bare below-aux |vb90 at C52 (out-of-order vs L2 C80 |vb60)
	scoreA := strings.Join([]string{
		"Vb After Meter by Tester",
		padTo("{ |3/4 |=C |vb112 }||", []struct {
			col int
			tok string
		}{
			{0, "|vb60"},
			{12, "|vb80"},
			{24, "|4/4"},
			{40, "|3/4"},
			{52, "|6/8"},
			{64, "|8/8"},
			{80, "|vb60"},
			{96, "|4/4"},
		}),
		padTo(">4                 ||", []struct {
			col int
			tok string
		}{
			{0, "1   2   3"},
			{12, "4   5   6"},
			{24, "1   2   3   4"},
			{40, "5   6   7"},
			{52, "1 2 3 4 5 6"},
			{64, "1 2 3 4 5 6 7 1"},
			{80, "6 5 4 3 2 1 2 3"},
			{96, "1   3   5   1"},
		}),
		padTo("                   ||", []struct {
			col int
			tok string
		}{{52, "|vb90"}}),
		"}||",
		"",
	}, "\n")

	rawA, err := eng.ParseAST(ctx, scoreA, false)
	if err != nil {
		t.Fatalf("ParseAST scoreA failed: %v", err)
	}
	var astA struct {
		TimeSegs []struct {
			StartCol   int     `json:"startCol"`
			Beats      int     `json:"beats"`
			BeatType   int     `json:"beatType"`
			Tempo      float64 `json:"tempo"`
			TempoValid bool    `json:"tempoValid"`
		} `json:"timeSegs"`
		Directions []struct {
			Kind  string  `json:"kind"`
			Col   int     `json:"col"`
			Tempo float64 `json:"tempo"`
		} `json:"directions"`
	}
	if err := json.Unmarshal(rawA, &astA); err != nil {
		t.Fatalf("unmarshal astA: %v", err)
	}
	wantSegsA := []struct {
		col   int
		b, bt int
		bpm   float64
		valid bool
	}{
		{0, 3, 4, 60, true},
		{24, 4, 4, 80, false},
		{40, 3, 4, 80, false},
		{52, 6, 8, 90, false},
		{64, 8, 8, 90, false},
		{96, 4, 4, 60, false},
	}
	if len(astA.TimeSegs) != len(wantSegsA) {
		t.Fatalf("expected %d timeSegs, got %d: %+v", len(wantSegsA), len(astA.TimeSegs), astA.TimeSegs)
	}
	for i, w := range wantSegsA {
		g := astA.TimeSegs[i]
		if g.StartCol != w.col || g.Beats != w.b || g.BeatType != w.bt || g.Tempo != w.bpm || g.TempoValid != w.valid {
			t.Fatalf("timeSeg[%d] mismatch: want %+v, got %+v", i, w, g)
		}
	}
	foundBelowVb90 := false
	for _, d := range astA.Directions {
		if d.Kind == "tempo" && d.Col == 52 && d.Tempo == 90 {
			foundBelowVb90 = true
		}
	}
	if !foundBelowVb90 {
		t.Fatalf("bare below-aux |vb90@52 missing from directions: %+v", astA.Directions)
	}

	// Verify MusicXML does NOT emit spurious metronome reset on mid-score meter changes
	tmpDir := t.TempDir()
	srcA := filepath.Join(tmpDir, "caseA.tymp")
	dstA := filepath.Join(tmpDir, "caseA.musicxml")
	if err := os.WriteFile(srcA, []byte(scoreA), 0o644); err != nil {
		t.Fatalf("write srcA: %v", err)
	}
	if _, err := eng.ExportMusicXML(ctx, srcA, dstA, false, false, false); err != nil {
		t.Fatalf("ExportMusicXML caseA failed: %v", err)
	}
	xmlBytesA, err := os.ReadFile(dstA)
	if err != nil {
		t.Fatalf("read dstA: %v", err)
	}
	wantXMLA := []string{"60", "80", "90", "60"}
	gotXMLA := extractPerMinutes(string(xmlBytesA))
	if strings.Join(gotXMLA, ",") != strings.Join(wantXMLA, ",") {
		t.Fatalf("MusicXML caseA <per-minute> mismatch: want %v, got %v", wantXMLA, gotXMLA)
	}

	// Verify Go SMF preserves |vb80 and |vb90 across every meter change
	smfA, err := converter.BuildSMFFromASTForWork(rawA, 0)
	if err != nil {
		t.Fatalf("BuildSMFFromASTForWork caseA: %v", err)
	}
	wantSMFA := [][2]int{{0, 60}, {12 * 120, 80}, {52 * 120, 90}, {80 * 120, 60}}
	gotSMFA := parseSMFTempos(smfA)
	if len(gotSMFA) != len(wantSMFA) {
		t.Fatalf("Go SMF caseA tempo events mismatch: want %v, got %v", wantSMFA, gotSMFA)
	}
	for i := range wantSMFA {
		if gotSMFA[i] != wantSMFA[i] {
			t.Fatalf("Go SMF caseA tempo[%d]: want %v, got %v", i, wantSMFA[i], gotSMFA[i])
		}
	}

	// Verify pure C99 SVP sorts cross-row directions chronologically
	svpExp := sv2.NewExporter(eng)
	svpBytesA, _, err := svpExp.ExportBytes(ctx, scoreA, sv2.ExportOptions{VocalsOnly: true, Seed: 7})
	if err != nil {
		t.Fatalf("ExportBytes SVP caseA failed: %v", err)
	}
	var svpA struct {
		Time struct {
			Tempo []struct {
				Position int64   `json:"position"`
				BPM      float64 `json:"bpm"`
			} `json:"tempo"`
		} `json:"time"`
	}
	if err := json.Unmarshal(svpBytesA, &svpA); err != nil {
		t.Fatalf("unmarshal svpA: %v", err)
	}
	const colBlicks = int64(176400000)
	wantSVPA := []struct {
		pos int64
		bpm int
	}{
		{0, 60},
		{12 * colBlicks, 80},
		{52 * colBlicks, 90},
		{80 * colBlicks, 60},
	}
	if len(svpA.Time.Tempo) != len(wantSVPA) {
		t.Fatalf("SVP caseA tempo count mismatch: want %+v, got %+v", wantSVPA, svpA.Time.Tempo)
	}
	for i, w := range wantSVPA {
		if svpA.Time.Tempo[i].Position != w.pos || int(svpA.Time.Tempo[i].BPM+0.5) != w.bpm {
			t.Fatalf("SVP caseA tempo[%d]: want %+v, got %+v", i, w, svpA.Time.Tempo[i])
		}
	}

	// Case B: Continuation groups — meter-only group inherits |vb80, explicit { |4/4 |vb60 } resets to 60!
	scoreB := strings.Join([]string{
		"Continuation Groups by Tester",
		padTo("{ |4/4 |=C |vb60 }||", []struct {
			col int
			tok string
		}{{16, "|vb80"}}),
		padTo(">4                ||", []struct {
			col int
			tok string
		}{{0, "1   2   3   4"}, {16, "5   6   7   1"}}),
		"}||",
		"{ |3/4 }          ||",
		padTo("                  ||", []struct {
			col int
			tok string
		}{{32, "3   4   5"}}),
		"}||",
		"{ |4/4 |vb60 }    ||",
		padTo("                  ||", []struct {
			col int
			tok string
		}{{44, "1   3   5   1"}}),
		"}||",
		"",
	}, "\n")

	rawB, err := eng.ParseAST(ctx, scoreB, false)
	if err != nil {
		t.Fatalf("ParseAST scoreB failed: %v", err)
	}
	var astB struct {
		TimeSegs []struct {
			StartCol   int     `json:"startCol"`
			Beats      int     `json:"beats"`
			BeatType   int     `json:"beatType"`
			Tempo      float64 `json:"tempo"`
			TempoValid bool    `json:"tempoValid"`
		} `json:"timeSegs"`
	}
	if err := json.Unmarshal(rawB, &astB); err != nil {
		t.Fatalf("unmarshal astB: %v", err)
	}
	if len(astB.TimeSegs) != 3 {
		t.Fatalf("expected 3 timeSegs in caseB, got %+v", astB.TimeSegs)
	}
	if astB.TimeSegs[1].Tempo != 80 || astB.TimeSegs[1].TempoValid {
		t.Fatalf("Group 2 meter-only segment must inherit 80 BPM with tempoValid=false, got %+v", astB.TimeSegs[1])
	}
	if astB.TimeSegs[2].Tempo != 60 || !astB.TimeSegs[2].TempoValid {
		t.Fatalf("Group 3 explicit |vb60 segment must have tempo=60, tempoValid=true, got %+v", astB.TimeSegs[2])
	}

	srcB := filepath.Join(tmpDir, "caseB.tymp")
	dstB := filepath.Join(tmpDir, "caseB.musicxml")
	if err := os.WriteFile(srcB, []byte(scoreB), 0o644); err != nil {
		t.Fatalf("write srcB: %v", err)
	}
	if _, err := eng.ExportMusicXML(ctx, srcB, dstB, false, false, false); err != nil {
		t.Fatalf("ExportMusicXML caseB failed: %v", err)
	}
	xmlBytesB, err := os.ReadFile(dstB)
	if err != nil {
		t.Fatalf("read dstB: %v", err)
	}
	xmlStrB := string(xmlBytesB)
	firstPartEnd := strings.Index(xmlStrB, "</part>")
	if firstPartEnd < 0 {
		t.Fatalf("missing </part> in MusicXML caseB")
	}
	wantXMLB := []string{"60", "80", "60"}
	gotXMLB := extractPerMinutes(xmlStrB[:firstPartEnd])
	if strings.Join(gotXMLB, ",") != strings.Join(wantXMLB, ",") {
		t.Fatalf("MusicXML caseB part 1 <per-minute> mismatch: want %v, got %v", wantXMLB, gotXMLB)
	}
	// Measure 3 (Group 2 pure meter change |3/4) must not emit any <metronome> in any part
	for _, seg := range strings.Split(xmlStrB, `<measure number="3">`)[1:] {
		m3End := strings.Index(seg, "</measure>")
		if m3End > 0 && strings.Contains(seg[:m3End], "<per-minute>") {
			t.Fatalf("MusicXML caseB measure 3 emitted bogus <metronome>:\n%s", seg[:m3End])
		}
	}
	smfB, err := converter.BuildSMFFromASTForWork(rawB, 0)
	if err != nil {
		t.Fatalf("BuildSMFFromASTForWork caseB: %v", err)
	}
	wantSMFB := [][2]int{{0, 60}, {16 * 120, 80}, {44 * 120, 60}}
	gotSMFB := parseSMFTempos(smfB)
	if len(gotSMFB) != len(wantSMFB) {
		t.Fatalf("Go SMF caseB tempo events mismatch: want %v, got %v", wantSMFB, gotSMFB)
	}
	for i := range wantSMFB {
		if gotSMFB[i] != wantSMFB[i] {
			t.Fatalf("Go SMF caseB tempo[%d]: want %v, got %v", i, wantSMFB[i], gotSMFB[i])
		}
	}
}

func TestBareLyricRowWithDashPreservesAllSyllablesAndLegacyAux(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	type parsedAST struct {
		Rows []struct {
			Line          int    `json:"line"`
			Role          string `json:"role"`
			OwnerVoiceIdx int    `json:"ownerVoiceIdx"`
		} `json:"rows"`
		Voices []struct {
			Line       int   `json:"line"`
			LyricLines []int `json:"lyricLines"`
			Notes      []struct {
				Col      int     `json:"col"`
				Degree   int     `json:"degree"`
				Step     string  `json:"step"`
				Alter    int     `json:"alter"`
				Octave   int     `json:"octave"`
				Lyric    *string `json:"lyric"`
				TieLyric bool    `json:"tieLyric"`
			} `json:"notes"`
		} `json:"voices"`
	}

	// Case 1: Bare /*lyrics*/ rows with '-' must preserve ALL lyrics and MUST NOT leak flat '-' onto below harmony!
	score1 := strings.Join([]string{
		"Lyric Dash Safety by Tester",
		"{ |4/4 |=C |vb100 }||",
		">4                 ||1   2   3   4   5   6   ",
		"/*lyrics*/         ||「听 说 - 你 今 天」       ",
		"[/*Harmony*/ >4    ||3   4   5   6   7   1   ",
		"/*lyrics*/         ||听 - 说 你 今 天         ",
		"}||",
		"",
	}, "\n")
	raw1, err := eng.ParseAST(ctx, score1, false)
	if err != nil {
		t.Fatalf("ParseAST score1 failed: %v", err)
	}
	var ast1 parsedAST
	if err := json.Unmarshal(raw1, &ast1); err != nil {
		t.Fatalf("unmarshal ast1: %v", err)
	}
	if len(ast1.Voices) != 2 {
		t.Fatalf("expected 2 voices in score1, got %d", len(ast1.Voices))
	}
	if len(ast1.Voices[0].LyricLines) != 1 || ast1.Voices[0].LyricLines[0] != 4 {
		t.Fatalf("expected v0.lyricLines=[4], got %v", ast1.Voices[0].LyricLines)
	}
	if len(ast1.Voices[1].LyricLines) != 1 || ast1.Voices[1].LyricLines[0] != 6 {
		t.Fatalf("expected v1.lyricLines=[6], got %v", ast1.Voices[1].LyricLines)
	}
	wantV0 := []string{"「听", "说", "", "你", "今", "天」"}
	for i, w := range wantV0 {
		got := ""
		if ast1.Voices[0].Notes[i].Lyric != nil {
			got = *ast1.Voices[0].Notes[i].Lyric
		}
		if got != w {
			t.Fatalf("v0 note[%d] lyric mismatch: want %q, got %q", i, w, got)
		}
	}
	if !ast1.Voices[0].Notes[2].TieLyric {
		t.Fatalf("expected v0 note[2] tieLyric=true for '-'")
	}
	for i, n := range ast1.Voices[1].Notes {
		if n.Alter != 0 {
			t.Fatalf("v1 harmony note[%d] got leaked accidental alter=%d from melody lyric '-'!", i, n.Alter)
		}
	}
	if !ast1.Voices[1].Notes[1].TieLyric || ast1.Voices[1].Notes[2].Lyric == nil || *ast1.Voices[1].Notes[2].Lyric != "说" {
		t.Fatalf("v1 independent lyrics corrupted after '-': %+v", ast1.Voices[1].Notes)
	}

	// Case 2: Dashes-only /*lyrics*/ row (e.g. starting with hold placeholders) keeps lyricLines & never flattens below voice
	score2 := strings.Join([]string{
		"Dashes Only Lyric by Tester",
		"{ |4/4 |=C |vb100 }||",
		">4                 ||1   2   3   4   ",
		"/*lyrics*/         ||-   -   -   -   ",
		"[/*Harmony*/ >4    ||3   4   5   6   ",
		"}||",
		"",
	}, "\n")
	raw2, err := eng.ParseAST(ctx, score2, false)
	if err != nil {
		t.Fatalf("ParseAST score2 failed: %v", err)
	}
	var ast2 parsedAST
	if err := json.Unmarshal(raw2, &ast2); err != nil {
		t.Fatalf("unmarshal ast2: %v", err)
	}
	if len(ast2.Voices) != 2 || len(ast2.Voices[0].LyricLines) != 1 || ast2.Voices[0].LyricLines[0] != 4 {
		t.Fatalf("dashes-only /*lyrics*/ lost lyricLines: %+v", ast2.Voices)
	}
	for i, n := range ast2.Voices[1].Notes {
		if n.Alter != 0 {
			t.Fatalf("dashes-only /*lyrics*/ leaked flat accidental onto v1 note[%d]", i)
		}
	}

	// Case 3: /*lyrics*/ row with Chinese + digit + '-' must NOT turn into a phantom numeric voice!
	score3 := strings.Join([]string{
		"Digit In Lyric by Tester",
		"{ |4/4 |=C |vb100 }||",
		">4                 ||1   2   3   4   5   ",
		"/*lyrics*/         ||第 1 天 - 亮       ",
		"}||",
		"",
	}, "\n")
	raw3, err := eng.ParseAST(ctx, score3, false)
	if err != nil {
		t.Fatalf("ParseAST score3 failed: %v", err)
	}
	var ast3 parsedAST
	if err := json.Unmarshal(raw3, &ast3); err != nil {
		t.Fatalf("unmarshal ast3: %v", err)
	}
	if len(ast3.Voices) != 1 {
		t.Fatalf("expected 1 voice (digit inside /*lyrics*/ must not spawn phantom voice), got %d", len(ast3.Voices))
	}
	if ast3.Voices[0].Notes[0].Lyric == nil || *ast3.Voices[0].Notes[0].Lyric != "第" {
		t.Fatalf("expected lyric '第' on note 0, got %+v", ast3.Voices[0].Notes[0])
	}

	// Case 4: Legacy compatibility — /*lyrics*/ row reused strictly as octave aux ('.' / '\'' only, like FINALE.txt:L8)
	score4 := strings.Join([]string{
		"Legacy Aux On Lyrics Head by Tester",
		"{ |4/4 |=C |vb100 }||",
		"/*lyrics*/         ||'   .           ",
		">4                 ||1   2           ",
		"}||",
		"",
	}, "\n")
	raw4, err := eng.ParseAST(ctx, score4, false)
	if err != nil {
		t.Fatalf("ParseAST score4 failed: %v", err)
	}
	var ast4 parsedAST
	if err := json.Unmarshal(raw4, &ast4); err != nil {
		t.Fatalf("unmarshal ast4: %v", err)
	}
	if len(ast4.Voices) != 1 || len(ast4.Voices[0].LyricLines) != 0 || ast4.Voices[0].Notes[0].Octave != 5 || ast4.Voices[0].Notes[1].Octave != 4 {
		t.Fatalf("legacy FINALE.txt-style /*lyrics*/ aux row compatibility broken: %+v", ast4.Voices)
	}
}

func TestV14VbrAndVsTempoResolution(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	// Group 1: 6/8 |vbr100 (qBPM=150, dotted-quarter=100) + C12 |4/4|vs6-4 (qBPM=100)
	// Group 2: { |6/8 |vs2-3 }|| (qBPM=150, still in vbr mode -> dotted-quarter=100)
	score := strings.Join([]string{
		"V14 Tempo Go Test by Tester",
		"{ |6/8 |=C |vbr100 }||            |4/4|vs6-4",
		">4                  ||1   2   3   4   5   6   7   ",
		"}||",
		"{ |6/8 |vs2-3 }     ||",
		">4                  ||                            1   2   3   ",
		"}||",
		"",
	}, "\n")

	raw, err := eng.ParseAST(ctx, score, false)
	if err != nil {
		t.Fatalf("ParseAST v1.4 failed: %v", err)
	}
	var ast struct {
		TimeSegs []struct {
			StartCol     int     `json:"startCol"`
			Beats        int     `json:"beats"`
			BeatType     int     `json:"beatType"`
			Tempo        float64 `json:"tempo"`
			DisplayTempo float64 `json:"displayTempo"`
			TempoUnit    string  `json:"tempoUnit"`
		} `json:"timeSegs"`
	}
	if err := json.Unmarshal(raw, &ast); err != nil {
		t.Fatalf("unmarshal v1.4 ast: %v", err)
	}
	if len(ast.TimeSegs) != 3 {
		t.Fatalf("expected 3 timeSegs, got %d: %+v", len(ast.TimeSegs), ast.TimeSegs)
	}
	if ast.TimeSegs[0].Tempo != 150 || ast.TimeSegs[0].DisplayTempo != 100 || ast.TimeSegs[0].TempoUnit != "dotted-quarter" {
		t.Fatalf("seg0 mismatch: %+v", ast.TimeSegs[0])
	}
	if ast.TimeSegs[1].StartCol != 12 || ast.TimeSegs[1].Tempo != 100 || ast.TimeSegs[1].TempoUnit != "quarter" {
		t.Fatalf("seg1 mismatch: %+v", ast.TimeSegs[1])
	}
	if ast.TimeSegs[2].StartCol != 28 || ast.TimeSegs[2].Tempo != 150 || ast.TimeSegs[2].DisplayTempo != 100 || ast.TimeSegs[2].TempoUnit != "dotted-quarter" {
		t.Fatalf("seg2 mismatch: %+v", ast.TimeSegs[2])
	}
}

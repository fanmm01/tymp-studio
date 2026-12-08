package engine_test

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"strings"
	"testing"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
)

func TestEngineSvpJianpuAndPermissions(t *testing.T) {
	eng := engine.New("../../core")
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
	bridge := sv2.NewBridgeClient(t.TempDir(), svpExp)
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
	aWs, err := ai.BuildAgyArgs(ai.ChatRequest{Permission: ai.PermWorkspaceAuto}, cfgNoFull, "")
	if err != nil || !strings.Contains(strings.Join(aWs, " "), "--mode auto --sandbox") {
		t.Fatalf("unexpected workspace-auto args: %v err=%v", aWs, err)
	}
}

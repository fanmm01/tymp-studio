package engine_test

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
)

func TestMidScoreMeter78AndJianpuSMF(t *testing.T) {
	eng := engine.New(testCoreDir())
	defer eng.Close()
	ctx := context.Background()

	// 《天堂漫游舞》 M1(2/4) -> M2-M4(4/4) -> M5(7/8, 14 cols) -> M6(4/4)
	head := strings.Repeat(" ", 8) + "|4/4" + strings.Repeat(" ", 44) + "|7/8" + strings.Repeat(" ", 10) + "|4/4"
	mel := "    1 2 " + // M1 (2/4, cols 0..7): 在那
		"3   5.  3*4 5 5 " + // M2 (4/4, cols 8..23)
		"4 3 2 3 5.+ 3*4 " + // M3 (4/4, cols 24..39)
		"3   3 2 1 2 3 4 " + // M4 (4/4, cols 40..55)
		"5.5+4*3 2 2 1 " + // M5 (7/8, cols 56..69 = 14 cols: 不 用 在 乎 世 界 多)
		"3   5.  3*4 5 5 " // M6 (4/4, cols 70..85)
	sample := "天堂漫游舞片段 by Tester\n" +
		"instruments: Vocal\n" +
		"{ |2/4 |=B |vb66 }||" + head + "\n" +
		"/*LV*/ *4||" + mel + "\n" +
		"/*lyrics*/||在那天堂是否真心可抛到天上是否可以跳舞直到天荒是否不用在乎世界多荒凉只要跳舞\n" +
		"}||\n"

	raw, err := eng.ParseAST(ctx, sample, false)
	if err != nil {
		t.Fatalf("ParseAST failed: %v", err)
	}
	var ast struct {
		Works []struct {
			MaxCol     int `json:"maxCol"`
			MaxMeasure int `json:"maxMeasure"`
		} `json:"works"`
		TimeSegs []struct {
			StartCol    int `json:"startCol"`
			MeasureBase int `json:"measureBase"`
			MCols       int `json:"mcols"`
			Beats       int `json:"beats"`
			BeatType    int `json:"beatType"`
			Accu        int `json:"accu"`
		} `json:"timeSegs"`
		Diagnostics []struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"diagnostics"`
	}
	if err := json.Unmarshal(raw, &ast); err != nil {
		t.Fatalf("invalid AST JSON: %v", err)
	}
	if len(ast.TimeSegs) != 4 {
		t.Fatalf("expected 4 timeSegs (2/4,4/4,7/8,4/4), got %d: %+v", len(ast.TimeSegs), ast.TimeSegs)
	}
	want := [][5]int{
		{0, 0, 8, 2, 4},
		{8, 1, 16, 4, 4},
		{56, 4, 14, 7, 8},
		{70, 5, 16, 4, 4},
	}
	for i, w := range want {
		got := ast.TimeSegs[i]
		if got.StartCol != w[0] || got.MeasureBase != w[1] || got.MCols != w[2] || got.Beats != w[3] || got.BeatType != w[4] {
			t.Fatalf("seg[%d]: got %+v, want startCol=%d measureBase=%d mcols=%d %d/%d", i, got, w[0], w[1], w[2], w[3], w[4])
		}
	}
	if ast.TimeSegs[2].Accu != 2 {
		t.Fatalf("expected 7/8 accu=2 (1 eighth = 2 cols), got %d", ast.TimeSegs[2].Accu)
	}
	if ast.Works[0].MaxMeasure != 6 {
		t.Fatalf("expected maxMeasure=6, got %d", ast.Works[0].MaxMeasure)
	}
	for _, d := range ast.Diagnostics {
		if strings.HasPrefix(d.Code, "METER_") {
			t.Fatalf("unexpected meter diagnostic: %+v", d)
		}
	}

	// Verify MusicXML export: exact measure durations (bad_dur == 0), <time>7/8</time>, and NO redundant <clef> after M1
	srcPath := filepath.Join(t.TempDir(), "in.tymp")
	if err := os.WriteFile(srcPath, []byte(sample), 0o644); err != nil {
		t.Fatalf("write src failed: %v", err)
	}
	xmlPath := filepath.Join(t.TempDir(), "out.musicxml")
	if _, err := eng.ExportMusicXML(ctx, srcPath, xmlPath, false, false, false); err != nil {
		t.Fatalf("ExportMusicXML failed: %v", err)
	}
	xmlBytes, err := os.ReadFile(xmlPath)
	if err != nil {
		t.Fatalf("read musicxml failed: %v", err)
	}
	type mxScore struct {
		Parts []struct {
			Measures []struct {
				Number     int `xml:"number,attr"`
				Attributes []struct {
					Divisions int `xml:"divisions"`
					Time      *struct {
						Beats    int `xml:"beats"`
						BeatType int `xml:"beat-type"`
					} `xml:"time"`
					Clef *struct {
						Sign string `xml:"sign"`
					} `xml:"clef"`
				} `xml:"attributes"`
				Notes []struct {
					Duration int       `xml:"duration"`
					Chord    *struct{} `xml:"chord"`
				} `xml:"note"`
			} `xml:"measure"`
		} `xml:"part"`
	}
	var sc mxScore
	if err := xml.Unmarshal(xmlBytes, &sc); err != nil {
		t.Fatalf("MusicXML parse failed: %v", err)
	}
	ms := sc.Parts[0].Measures
	if len(ms) != 6 {
		t.Fatalf("expected 6 MusicXML measures, got %d", len(ms))
	}
	div := ms[0].Attributes[0].Divisions
	curB, curBT := 2, 4
	for _, m := range ms {
		for _, a := range m.Attributes {
			if m.Number > 1 && a.Clef != nil {
				t.Fatalf("unexpected redundant <clef> on measure %d", m.Number)
			}
			if a.Time != nil {
				curB, curBT = a.Time.Beats, a.Time.BeatType
			}
		}
		if m.Number == 5 && (curB != 7 || curBT != 8) {
			t.Fatalf("measure 5 expected 7/8, got %d/%d", curB, curBT)
		}
		if m.Number == 6 && (curB != 4 || curBT != 4) {
			t.Fatalf("measure 6 expected 4/4, got %d/%d", curB, curBT)
		}
		sum := 0
		for _, nt := range m.Notes {
			if nt.Chord == nil {
				sum += nt.Duration
			}
		}
		expected := div * 4 * curB / curBT
		if sum != expected {
			t.Fatalf("measure %d (%d/%d): duration sum=%d, want %d (bad_dur)", m.Number, curB, curBT, sum, expected)
		}
	}

	// Verify pure C99 tymp2svp meter axis includes 7/8 at index 4 and 4/4 at index 5
	svpExp := sv2.NewExporter(eng)
	svpBytes, _, err := svpExp.ExportBytes(ctx, sample, sv2.ExportOptions{VocalsOnly: true})
	if err != nil {
		t.Fatalf("ExportBytes failed: %v", err)
	}
	var svpDoc struct {
		Time struct {
			Meter []struct {
				Index       int `json:"index"`
				Numerator   int `json:"numerator"`
				Denominator int `json:"denominator"`
			} `json:"meter"`
		} `json:"time"`
	}
	if err := json.Unmarshal(svpBytes, &svpDoc); err != nil {
		t.Fatalf("invalid svp JSON: %v", err)
	}
	found78 := false
	for _, mt := range svpDoc.Time.Meter {
		if mt.Index == 4 && mt.Numerator == 7 && mt.Denominator == 8 {
			found78 = true
		}
	}
	if !found78 {
		t.Fatalf("expected 7/8 meter at index 4 in .svp, got %+v", svpDoc.Time.Meter)
	}

	// Verify Jianpu SVG includes inline 7/8 badge
	jp, err := jianpu.RenderSVG(raw, jianpu.Options{WorkIdx: 0, MeasuresPerRow: 4, ShowLyrics: true})
	if err != nil {
		t.Fatalf("jianpu RenderSVG failed: %v", err)
	}
	if !strings.Contains(strings.Join(jp.Pages, "\n"), ">7/8<") {
		t.Fatalf("expected inline 7/8 badge in Jianpu SVG")
	}

	// Verify pure-Go SMF fallback emits 0xFF 0x58 0x04 0x07 0x03 (7/8)
	smf, err := converter.BuildSMFFromAST(raw)
	if err != nil {
		t.Fatalf("BuildSMFFromAST failed: %v", err)
	}
	if !bytes.Contains(smf, []byte{0xFF, 0x58, 0x04, 7, 3, 24, 8}) {
		t.Fatalf("expected SMF 7/8 time signature meta event (FF 58 04 07 03 18 08)")
	}

	// Verify strict parser does NOT misparse rule.txt:171 '|3/2176714/321712' or '|3/4' above '=='
	tricky := "Guard by Tester\n{ |4/4 |=C |vb120 }||\n  ||   |3/2176714/321712  |3/4\n>4||1  ====               ==  5\n}||\n"
	traw, err := eng.ParseAST(ctx, tricky, false)
	if err != nil {
		t.Fatalf("tricky ParseAST failed: %v", err)
	}
	var tast struct {
		TimeSegs []struct {
			Beats    int `json:"beats"`
			BeatType int `json:"beatType"`
		} `json:"timeSegs"`
	}
	if err := json.Unmarshal(traw, &tast); err != nil {
		t.Fatalf("tricky JSON failed: %v", err)
	}
	if len(tast.TimeSegs) != 1 || tast.TimeSegs[0].Beats != 4 || tast.TimeSegs[0].BeatType != 4 {
		t.Fatalf("strict meter parser falsely matched aux replacement: %+v", tast.TimeSegs)
	}

	// Verify loose compatibility: |7/8 on chord row and non-'=' aux row both work
	loose := "Loose by Tester\n{ |4/4 |=C |vb120 }||\nchords:||C               |7/8          \n  ||                              |4/4\n>4||1   2   3   4   5 6 7 1 2 3 4 5   \n}||\n"
	lraw, err := eng.ParseAST(ctx, loose, false)
	if err != nil {
		t.Fatalf("loose ParseAST failed: %v", err)
	}
	var last struct {
		TimeSegs []struct {
			StartCol int `json:"startCol"`
			Beats    int `json:"beats"`
			BeatType int `json:"beatType"`
		} `json:"timeSegs"`
	}
	if err := json.Unmarshal(lraw, &last); err != nil {
		t.Fatalf("loose JSON failed: %v", err)
	}
	if len(last.TimeSegs) != 3 || last.TimeSegs[1].Beats != 7 || last.TimeSegs[1].BeatType != 8 || last.TimeSegs[2].Beats != 4 {
		t.Fatalf("expected 4/4 -> 7/8 -> 4/4 from chord & aux rows, got %+v", last.TimeSegs)
	}
}

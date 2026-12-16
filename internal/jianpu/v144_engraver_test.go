package jianpu

import (
	"encoding/json"
	"encoding/xml"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

func TestV144_P2_6_DisplayTempoAndTempoUnitParity(t *testing.T) {
	// 6/8 |vbr100 -> quarter tempo = 150, displayTempo = 100, tempoUnit = "dotted-quarter"
	doc := AstDoc{
		Works: []AstWork{{Index: 0, Title: "Compound", MaxCol: 12, MaxMeasure: 1}},
		TimeSegs: []AstTimeSeg{{
			Work: 0, StartCol: 0, MeasureBase: 0, MCols: 12,
			Beats: 6, BeatType: 8, Accu: 4, Fifths: 0,
			Tempo: 150, DisplayTempo: 100, TempoUnit: "dotted-quarter",
		}},
		Voices: []AstVoice{{
			Index: 0, ID: "P1", NameZh: "旋律", WorkIdx: 0, IsMelody: true,
			Notes: []AstNote{{Col: 0, Dur: 6, Step: "C", Octave: 4, Degree: 1}},
		}},
	}
	raw, _ := json.Marshal(doc)
	res, err := RenderSVG(raw, Options{MeasuresPerRow: 4})
	if err != nil || len(res.Pages) == 0 {
		t.Fatalf("RenderSVG failed: %v", err)
	}
	if !strings.Contains(res.Pages[0], "♩.=100") {
		t.Fatalf("P2-6: expected dotted-quarter header ♩.=100, got SVG without it")
	}
	if strings.Contains(res.Pages[0], "♩=150") {
		t.Fatalf("P2-6: must not display raw quarter BPM ♩=150 when tempoUnit=dotted-quarter")
	}

	// Fractional BPM 92.5 must not round to 93.
	doc.TimeSegs[0].Tempo = 92.5
	doc.TimeSegs[0].DisplayTempo = 92.5
	doc.TimeSegs[0].TempoUnit = "quarter"
	raw2, _ := json.Marshal(doc)
	res2, err := RenderSVG(raw2, Options{MeasuresPerRow: 4})
	if err != nil {
		t.Fatalf("RenderSVG failed: %v", err)
	}
	if !strings.Contains(res2.Pages[0], "♩=92.5") {
		t.Fatalf("P2-6: expected fractional BPM ♩=92.5 preserved")
	}
}

func TestV144_P2_7_UnderlineBeamsNeverCrossOddEighthBarlinesAndGroupCompoundSixEight(t *testing.T) {
	// Two 3/8 measures (each 6 cols): eighth notes (dur=2) at cols 0,2,4 (M1) and 6,8,10 (M2).
	// Previously global floor(col/4) merged col 4 (M1) with col 6 (M2) across the barline!
	notes38 := []AstNote{
		{Col: 0, Dur: 2, Step: "C", Octave: 4, Degree: 1},
		{Col: 2, Dur: 2, Step: "D", Octave: 4, Degree: 2},
		{Col: 4, Dur: 2, Step: "E", Octave: 4, Degree: 3},
		{Col: 6, Dur: 2, Step: "F", Octave: 4, Degree: 4},
		{Col: 8, Dur: 2, Step: "G", Octave: 4, Degree: 5},
		{Col: 10, Dur: 2, Step: "A", Octave: 4, Degree: 6},
	}
	doc := AstDoc{
		Works: []AstWork{{Index: 0, Title: "ThreeEight", MaxCol: 12, MaxMeasure: 2}},
		TimeSegs: []AstTimeSeg{{
			Work: 0, StartCol: 0, MeasureBase: 0, MCols: 6,
			Beats: 3, BeatType: 8, Accu: 4, Tempo: 120,
		}},
		Voices: []AstVoice{{
			Index: 0, ID: "P1", NameZh: "旋律", WorkIdx: 0, IsMelody: true,
			Notes: notes38,
		}},
	}
	raw, _ := json.Marshal(doc)
	res, err := RenderSVG(raw, Options{MeasuresPerRow: 4})
	if err != nil {
		t.Fatalf("RenderSVG 3/8 failed: %v", err)
	}
	svg := res.Pages[0]
	var xchk any
	if err := xml.Unmarshal([]byte(svg), &xchk); err != nil {
		t.Fatalf("invalid SVG XML: %v", err)
	}

	// Extract barlines and underline segments (`class="jp-ul"`).
	reBar := regexp.MustCompile(`<line x1="([0-9.]+)"[^>]*class="jp-bar"`)
	reUl := regexp.MustCompile(`<line x1="([0-9.]+)" y1="([0-9.]+)" x2="([0-9.]+)" y2="[0-9.]+" class="jp-ul"`)
	barMatches := reBar.FindAllStringSubmatch(svg, -1)
	ulMatches := reUl.FindAllStringSubmatch(svg, -1)
	if len(barMatches) < 2 {
		t.Fatalf("expected >=2 barlines, got %d", len(barMatches))
	}
	// Middle barline between M1 and M2
	midBarX, _ := strconv.ParseFloat(barMatches[1][1], 64)
	if len(ulMatches) != 2 {
		t.Fatalf("P2-7: expected exactly 2 compound 3/8 underline beams (1 per measure), got %d", len(ulMatches))
	}
	for _, m := range ulMatches {
		x1, _ := strconv.ParseFloat(m[1], 64)
		x2, _ := strconv.ParseFloat(m[3], 64)
		if x1 < midBarX && x2 > midBarX {
			t.Fatalf("P2-7: underline beam [%.1f, %.1f] illegally crossed barline at %.1f", x1, x2, midBarX)
		}
	}
}

func TestV144_P2_11_MixedDenominatorGroupIdReanchor(t *testing.T) {
	// Parent `=` grid (grpId=1): note0 (15/1), sub-tuplet note1 (10/3), note2 (10/3), note3 (10/3), note4 (15/1).
	// Before P2-11 fix, returning to dden=1 reused stale grpAccNum=15 from before the sub-tuplet, jumping note4 backward!
	notes := []AstNote{
		{Col: 0, Dur: 1, DurNum: 15, DurDen: 1, GrpID: 1, GrpOrd: 0, Step: "C", Octave: 4, Degree: 1},
		{Col: 0, Dur: 1, DurNum: 10, DurDen: 3, GrpID: 1, GrpOrd: 1, Step: "D", Octave: 4, Degree: 2},
		{Col: 0, Dur: 1, DurNum: 10, DurDen: 3, GrpID: 1, GrpOrd: 2, Step: "E", Octave: 4, Degree: 3},
		{Col: 0, Dur: 1, DurNum: 10, DurDen: 3, GrpID: 1, GrpOrd: 3, Step: "F", Octave: 4, Degree: 4},
		{Col: 0, Dur: 1, DurNum: 15, DurDen: 1, GrpID: 1, GrpOrd: 4, Step: "G", Octave: 4, Degree: 5},
	}
	spans := computeNoteSpans(notes)
	if len(spans) != 5 {
		t.Fatalf("expected 5 spans, got %d", len(spans))
	}
	for i := 1; i < len(spans); i++ {
		if spans[i].startColF < spans[i-1].endColF-1e-6 {
			t.Fatalf("P2-11: span[%d] startColF=%.4f jumped backward behind span[%d] endColF=%.4f",
				i, spans[i].startColF, i-1, spans[i-1].endColF)
		}
	}
	// Total tick60 = 15 + 10/3*3 + 15 = 40 tick60 = 40/15 cols = 2.6667 cols
	wantEnd := 40.0 / 15.0
	if spans[4].endColF < wantEnd-1e-4 || spans[4].endColF > wantEnd+1e-4 {
		t.Fatalf("P2-11: expected final endColF=%.4f, got %.4f", wantEnd, spans[4].endColF)
	}
}

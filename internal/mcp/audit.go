package mcp

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
)

type auditIssue struct {
	Severity   string `json:"severity"`
	Category   string `json:"category"`
	Voice      string `json:"voice"`
	Line       int    `json:"line"`
	Col        int    `json:"col"`
	Measure    int    `json:"measure"`
	Message    string `json:"message"`
	Suggestion string `json:"suggestion"`
}

type auditReport struct {
	Source       string       `json:"source"`
	IssueCount   int          `json:"issueCount"`
	ErrorCount   int          `json:"errorCount"`
	WarningCount int          `json:"warningCount"`
	Summary      string       `json:"summary"`
	Issues       []auditIssue `json:"issues"`
}

type auditTimeSeg struct {
	Work        int     `json:"work"`
	StartCol    int     `json:"startCol"`
	MeasureBase int     `json:"measureBase"`
	MCols       int     `json:"mcols"`
	Tempo       float64 `json:"tempo"`
}

type auditAST struct {
	TimeSegs []auditTimeSeg `json:"timeSegs"`
	Voices   []struct {
		Index      int    `json:"index"`
		WorkIdx    int    `json:"workIdx"`
		ID         string `json:"id"`
		NameEn     string `json:"nameEn"`
		NameZh     string `json:"nameZh"`
		Line       int    `json:"line"`
		Program    int    `json:"program"`
		Kind       int    `json:"kind"`
		IsMelody   bool   `json:"isMelody"`
		IsHarmony  bool   `json:"isHarmony"`
		LyricLines []int  `json:"lyricLines"`
		Notes      []struct {
			Col     int  `json:"col"`
			Dur     int  `json:"dur"`
			Midi    int  `json:"midi"`
			IsRest  bool `json:"isRest"`
			TieStop bool `json:"tieStop"`
		} `json:"notes"`
	} `json:"voices"`
	Diagnostics []struct {
		Severity string `json:"severity"`
		Line     int    `json:"line"`
		Col      int    `json:"col"`
		Code     string `json:"code"`
		Message  string `json:"message"`
	} `json:"diagnostics"`
}

// 1-based GM program numbers (matching core/instruments.h gm_program 1..128)
func auditVoiceBounds(program int, isVocal bool) (int, int) {
	if isVocal || (program >= 53 && program <= 55) {
		return 48, 84 // C3..C6 practical vocal range
	}
	if program >= 33 && program <= 40 {
		return 28, 67 // Bass E1..G4
	}
	if program >= 25 && program <= 32 {
		return 40, 88 // Guitar E2..E6
	}
	if program == 41 {
		return 55, 100 // Violin G3..E7
	}
	if program == 43 {
		return 36, 76 // Cello C2..E5
	}
	return 21, 108
}

type integratedSeg struct {
	startCol    int
	startSec    float64
	bpm         float64
	measureBase int
	mcols       int
}

func buildIntegratedSegs(allSegs []auditTimeSeg, workIdx int) []integratedSeg {
	var ws []auditTimeSeg
	for _, s := range allSegs {
		if s.Work == workIdx {
			ws = append(ws, s)
		}
	}
	if len(ws) == 0 {
		ws = append(ws, auditTimeSeg{Work: workIdx, StartCol: 0, MeasureBase: 0, MCols: 16, Tempo: 120})
	}
	sort.SliceStable(ws, func(i, j int) bool {
		if ws[i].StartCol != ws[j].StartCol {
			return ws[i].StartCol < ws[j].StartCol
		}
		return ws[i].MeasureBase < ws[j].MeasureBase
	})
	out := make([]integratedSeg, 0, len(ws))
	curSec := 0.0
	prevCol := 0
	prevBpm := 120.0
	for i, s := range ws {
		bpm := s.Tempo
		if bpm <= 0 {
			bpm = prevBpm
		}
		mcols := s.MCols
		if mcols <= 0 {
			mcols = 16
		}
		if i == 0 {
			curSec = float64(s.StartCol) * (15.0 / bpm)
		} else if s.StartCol > prevCol {
			curSec += float64(s.StartCol-prevCol) * (15.0 / prevBpm)
		}
		out = append(out, integratedSeg{
			startCol:    s.StartCol,
			startSec:    curSec,
			bpm:         bpm,
			measureBase: s.MeasureBase,
			mcols:       mcols,
		})
		prevCol = s.StartCol
		prevBpm = bpm
	}
	return out
}

func segsColToSec(segs []integratedSeg, col int) float64 {
	if len(segs) == 0 {
		return float64(col) * (15.0 / 120.0)
	}
	chosen := segs[0]
	for _, s := range segs {
		if s.startCol <= col {
			chosen = s
		} else {
			break
		}
	}
	return chosen.startSec + float64(col-chosen.startCol)*(15.0/chosen.bpm)
}

func segsColToMeasure(segs []integratedSeg, col int) int {
	if len(segs) == 0 {
		return col/16 + 1
	}
	chosen := segs[0]
	for _, s := range segs {
		if s.startCol <= col {
			chosen = s
		} else {
			break
		}
	}
	if col < chosen.startCol {
		return 1
	}
	return chosen.measureBase + (col-chosen.startCol)/chosen.mcols + 1
}

func runScoreTheoryAudit(rawAST []byte, source string) auditReport {
	var ast auditAST
	_ = json.Unmarshal(rawAST, &ast)
	issues := make([]auditIssue, 0)

	segCache := map[int][]integratedSeg{}
	getSegs := func(workIdx int) []integratedSeg {
		if s, ok := segCache[workIdx]; ok {
			return s
		}
		s := buildIntegratedSegs(ast.TimeSegs, workIdx)
		segCache[workIdx] = s
		return s
	}

	for _, d := range ast.Diagnostics {
		sev := "warning"
		if d.Severity == "error" {
			sev = "error"
		} else if d.Severity == "info" {
			sev = "info"
		}
		issues = append(issues, auditIssue{
			Severity:   sev,
			Category:   "syntax",
			Voice:      "-",
			Line:       d.Line,
			Col:        d.Col,
			Measure:    segsColToMeasure(getSegs(0), d.Col),
			Message:    fmt.Sprintf("[%s] %s", d.Code, d.Message),
			Suggestion: "请修复解析诊断与拍长对齐问题",
		})
	}

	for _, v := range ast.Voices {
		if v.Kind != 0 || len(v.Notes) == 0 {
			continue
		}
		vName := v.NameZh
		if vName == "" {
			vName = v.NameEn
		}
		if vName == "" {
			vName = v.ID
		}
		isVocal := v.IsMelody || v.IsHarmony || len(v.LyricLines) > 0
		lo, hi := auditVoiceBounds(v.Program, isVocal)
		segs := getSegs(v.WorkIdx)

		type noteRec struct {
			col  int
			dur  int
			midi int
		}
		notes := make([]noteRec, 0, len(v.Notes))
		for _, n := range v.Notes {
			if !n.IsRest && n.Midi > 0 && !n.TieStop {
				d := n.Dur
				if d < 1 {
					d = 1
				}
				notes = append(notes, noteRec{col: n.Col, dur: d, midi: n.Midi})
			}
		}
		sort.Slice(notes, func(i, j int) bool { return notes[i].col < notes[j].col })

		phraseStart := -1.0
		lastEnd := -1.0
		prevMidi := -1
		reportedBreath := false

		for _, n := range notes {
			s0 := segsColToSec(segs, n.col)
			s1 := segsColToSec(segs, n.col+n.dur)
			meas := segsColToMeasure(segs, n.col)

			if n.midi < lo || n.midi > hi {
				hint := "建议上移八度或交给低音声部"
				if n.midi > hi {
					hint = "建议下移八度或降低调性"
				}
				issues = append(issues, auditIssue{
					Severity:   "warning",
					Category:   "range",
					Voice:      vName,
					Line:       v.Line,
					Col:        n.col,
					Measure:    meas,
					Message:    fmt.Sprintf("声部「%s」第 %d 小节音高 MIDI %d 超出舒适音域 [%d..%d]", vName, meas, n.midi, lo, hi),
					Suggestion: hint,
				})
			}

			if isVocal {
				gap := 99.0
				if lastEnd >= 0 {
					gap = s0 - lastEnd
				}
				if gap >= 0.25 {
					phraseStart = s0
					reportedBreath = false
				} else if prevMidi > 0 && math.Abs(float64(n.midi-prevMidi)) > 12 {
					issues = append(issues, auditIssue{
						Severity:   "warning",
						Category:   "leap",
						Voice:      vName,
						Line:       v.Line,
						Col:        n.col,
						Measure:    meas,
						Message:    fmt.Sprintf("人声「%s」第 %d 小节出现超八度大跳 (%+d 半音)", vName, meas, n.midi-prevMidi),
						Suggestion: "连续超八度大跳演唱难度偏高，建议增加过渡音或调整八度",
					})
				}
				// Evaluate >8.0s breath check on BOTH multi-note phrases and single long held notes
				if phraseStart >= 0 && !reportedBreath && s1-phraseStart > 8.0 {
					reportedBreath = true
					issues = append(issues, auditIssue{
						Severity:   "warning",
						Category:   "breath",
						Voice:      vName,
						Line:       v.Line,
						Col:        n.col,
						Measure:    meas,
						Message:    fmt.Sprintf("人声「%s」第 %d 小节连续演唱已超过 %.1f 秒无换气休止", vName, meas, s1-phraseStart),
						Suggestion: "建议在乐句间留出 >=0.25 秒休止（0）用于自然换气",
					})
				}
				if s1 > lastEnd {
					lastEnd = s1
				}
				prevMidi = n.midi
			}
		}
	}

	errCnt, warnCnt := 0, 0
	for _, it := range issues {
		if it.Severity == "error" {
			errCnt++
		} else if it.Severity == "warning" {
			warnCnt++
		}
	}
	summary := "乐理与演唱性自检全部通过（0 错误，0 警告）"
	if len(issues) > 0 {
		summary = fmt.Sprintf("发现 %d 项建议（%d 错误 · %d 警告）", len(issues), errCnt, warnCnt)
	}
	return auditReport{
		Source:       source,
		IssueCount:   len(issues),
		ErrorCount:   errCnt,
		WarningCount: warnCnt,
		Summary:      summary,
		Issues:       issues,
	}
}

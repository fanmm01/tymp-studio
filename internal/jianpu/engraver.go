package jianpu

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

// Subset of C core JSON AST needed for crisp A4 vector Jianpu engraving.
type AstDoc struct {
	Works    []AstWork    `json:"works"`
	TimeSegs []AstTimeSeg `json:"timeSegs"`
	Voices   []AstVoice   `json:"voices"`
	Chords   []AstChord   `json:"chords"`
}

type AstWork struct {
	Index      int    `json:"index"`
	Title      string `json:"title"`
	Author     string `json:"author"`
	MaxCol     int    `json:"maxCol"`
	MaxMeasure int    `json:"maxMeasure"`
}

type AstTimeSeg struct {
	Work         int     `json:"work"`
	StartCol     int     `json:"startCol"`
	MeasureBase  int     `json:"measureBase"`
	MCols        int     `json:"mcols"`
	Beats        int     `json:"beats"`
	BeatType     int     `json:"beatType"`
	Accu         int     `json:"accu"`
	Fifths       int     `json:"fifths"`
	IsMinor      bool    `json:"isMinor"`
	Tempo        float64 `json:"tempo"`
	DisplayTempo float64 `json:"displayTempo"`
	TempoUnit    string  `json:"tempoUnit"`
}

func formatTempoHeader(seg AstTimeSeg) string {
	bpm := seg.DisplayTempo
	if bpm <= 0 {
		bpm = seg.Tempo
	}
	if bpm <= 0 {
		bpm = 120
	}
	glyph := "♩"
	if seg.TempoUnit == "dotted-quarter" {
		glyph = "♩."
	}
	rounded := math.Round(bpm*100) / 100
	if math.Abs(rounded-math.Round(rounded)) < 1e-6 {
		return fmt.Sprintf("%s=%.0f", glyph, rounded)
	}
	return fmt.Sprintf("%s=%g", glyph, rounded)
}

type AstVoice struct {
	Index      int       `json:"index"`
	Line       int       `json:"line"`
	ID         string    `json:"id"`
	NameEn     string    `json:"nameEn"`
	NameZh     string    `json:"nameZh"`
	WorkIdx    int       `json:"workIdx"`
	IsMelody   bool      `json:"isMelody"`
	IsHarmony  bool      `json:"isHarmony"`
	IsAccomp   bool      `json:"isAccomp"`
	IsEmpty    bool      `json:"isEmpty"`
	Kind       int       `json:"kind"`
	OctaveBase int       `json:"octaveBase"`
	Notes      []AstNote `json:"notes"`
}

type AstGraceNote struct {
	Degree int    `json:"degree"`
	Step   string `json:"step"`
	Alter  int    `json:"alter"`
	Midi   int    `json:"midi"`
	Octave int    `json:"octave"`
}

type AstNote struct {
	Col        int            `json:"col"`
	SrcCol     int            `json:"srcCol"`
	Dur        int            `json:"dur"`
	DurNum     int            `json:"durNum"`
	DurDen     int            `json:"durDen"`
	GrpID      int            `json:"grpId"`
	GrpOrd     int            `json:"grpOrd"`
	Step       string         `json:"step"`
	Alter      int            `json:"alter"`
	Octave     int            `json:"octave"`
	Degree     int            `json:"degree"`
	IsRest     bool           `json:"isRest"`
	IsChord    bool           `json:"isChord"`
	TmActual   int            `json:"tmActual"`
	TmNormal   int            `json:"tmNormal"`
	TupletPos  int            `json:"tupletPos"`
	TieStart   bool           `json:"tieStart"`
	TieStop    bool           `json:"tieStop"`
	TieLyric   bool           `json:"tieLyric"`
	Lyric      *string        `json:"lyric"`
	LyricRuby  string         `json:"lyricRuby"`
	GraceKind  string         `json:"graceKind"`
	Graces     []AstGraceNote `json:"graces"`
	Ornaments  []string       `json:"ornaments"`
	TrillAlter int            `json:"trillAlter"`
}

type noteSpan struct {
	nt        AstNote
	startColF float64
	endColF   float64
}

func computeNoteSpans(notes []AstNote) []noteSpan {
	const tickPerCol = 15.0
	type indexed struct {
		nt  AstNote
		idx int
	}
	ord := make([]indexed, len(notes))
	for i, n := range notes {
		ord[i] = indexed{nt: n, idx: i}
	}
	sort.SliceStable(ord, func(i, j int) bool {
		a, b := ord[i].nt, ord[j].nt
		if a.Col != b.Col {
			return a.Col < b.Col
		}
		if a.GrpID != b.GrpID && a.GrpID > 0 && b.GrpID > 0 {
			return a.GrpID < b.GrpID
		}
		if a.GrpID == b.GrpID && a.GrpID > 0 && a.GrpOrd != b.GrpOrd {
			return a.GrpOrd < b.GrpOrd
		}
		if a.IsChord != b.IsChord {
			return !a.IsChord && b.IsChord
		}
		return ord[i].idx < ord[j].idx
	})

	out := make([]noteSpan, 0, len(ord))
	curGid := 0
	grpBase := 0.0
	grpAccNum := 0.0
	grpDen := 1.0
	grpPrevEnd := 0.0
	anchorStart := 0.0
	anchorEnd := tickPerCol
	hasAnchor := false

	for _, item := range ord {
		n := item.nt
		var startTick, endTick float64
		if n.IsChord && hasAnchor {
			startTick = anchorStart
			endTick = anchorEnd
		} else {
			hasFrac := n.DurNum > 0 && n.DurDen > 0
			dnum := float64(n.DurNum)
			dden := float64(n.DurDen)
			if !hasFrac {
				d := n.Dur
				if d < 1 {
					d = 1
				}
				dnum = float64(d) * tickPerCol
				dden = 1.0
			}
			if n.GrpID > 0 {
				if n.GrpID != curGid {
					curGid = n.GrpID
					grpBase = float64(n.Col) * tickPerCol
					grpAccNum = 0
					grpDen = dden
					grpPrevEnd = grpBase
				}
				if dden == grpDen {
					grpAccNum += dnum
					newEnd := grpBase + grpAccNum/grpDen
					startTick = grpPrevEnd
					endTick = newEnd
					grpPrevEnd = newEnd
				} else {
					grpBase = grpPrevEnd
					grpDen = dden
					grpAccNum = dnum
					newEnd := grpBase + grpAccNum/grpDen
					startTick = grpPrevEnd
					endTick = newEnd
					grpPrevEnd = newEnd
				}
			} else {
				curGid = 0
				startTick = float64(n.Col) * tickPerCol
				endTick = startTick + dnum/dden
			}
			if endTick <= startTick {
				endTick = startTick + 1.0
			}
			anchorStart = startTick
			anchorEnd = endTick
			hasAnchor = true
		}
		out = append(out, noteSpan{
			nt:        n,
			startColF: startTick / tickPerCol,
			endColF:   endTick / tickPerCol,
		})
	}
	return out
}

func activeSegAtCol(segs []AstTimeSeg, col int) AstTimeSeg {
	chosen := segs[0]
	for _, s := range segs {
		if s.StartCol <= col {
			chosen = s
		} else {
			break
		}
	}
	return chosen
}

type AstChord struct {
	Work   int    `json:"work"`
	Col    int    `json:"col"`
	Raw    string `json:"raw"`
	IsNone bool   `json:"isNone"`
}

type Options struct {
	WorkIdx        int   `json:"workIdx"`
	VoiceIndices   []int `json:"voiceIndices,omitempty"` // empty => vocals or first 4 voices
	MeasuresPerRow int   `json:"measuresPerRow"`         // default 4
	ShowChords     bool  `json:"showChords"`
	ShowLyrics     bool  `json:"showLyrics"`
	ShowFretboards bool  `json:"showFretboards,omitempty"`
}

var goGuitarFretboards = map[string][6]int{
	"C": {-1, 3, 2, 0, 1, 0}, "G": {3, 2, 0, 0, 0, 3}, "D": {-1, -1, 0, 2, 3, 2},
	"A": {-1, 0, 2, 2, 2, 0}, "E": {0, 2, 2, 1, 0, 0}, "F": {1, 3, 3, 2, 1, 1},
	"Am": {-1, 0, 2, 2, 1, 0}, "Em": {0, 2, 2, 0, 0, 0}, "Dm": {-1, -1, 0, 2, 3, 1},
	"Bm": {-1, 2, 4, 4, 3, 2}, "G7": {3, 2, 0, 0, 0, 1}, "C7": {-1, 3, 2, 3, 1, 0},
	"D7": {-1, -1, 0, 2, 1, 2}, "A7": {-1, 0, 2, 0, 2, 0}, "E7": {0, 2, 0, 1, 0, 0},
}

func renderGoMiniFretboard(raw string, x, y float64) string {
	key := strings.TrimSpace(raw)
	if idx := strings.IndexByte(key, '/'); idx > 0 {
		key = key[:idx]
	}
	frets, ok := goGuitarFretboards[key]
	if !ok {
		return ""
	}
	const w, h = 18.0, 16.0
	sx, sy := w/5.0, h/4.0
	var b strings.Builder
	b.WriteString(fmt.Sprintf(`<g class="jp-fret" transform="translate(%.1f,%.1f)">`, x, y))
	b.WriteString(fmt.Sprintf(`<line x1="0" y1="0" x2="%.0f" y2="0" stroke="#111827" stroke-width="1.4"/>`, w))
	for s := 0; s < 6; s++ {
		lx := float64(s) * sx
		b.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="0" x2="%.1f" y2="%.0f" stroke="#6b7280" stroke-width="0.6"/>`, lx, lx, h))
	}
	for f := 1; f <= 4; f++ {
		ly := float64(f) * sy
		b.WriteString(fmt.Sprintf(`<line x1="0" y1="%.1f" x2="%.0f" y2="%.1f" stroke="#9ca3af" stroke-width="0.5"/>`, ly, w, ly))
	}
	for s := 0; s < 6; s++ {
		fr := frets[s]
		cx := float64(s) * sx
		if fr < 0 {
			b.WriteString(fmt.Sprintf(`<text x="%.1f" y="-1.5" text-anchor="middle" font-size="4.5" fill="#6b7280">x</text>`, cx))
		} else if fr == 0 {
			b.WriteString(fmt.Sprintf(`<circle cx="%.1f" cy="-2.5" r="1.1" fill="none" stroke="#374151" stroke-width="0.6"/>`, cx))
		} else if fr <= 4 {
			cy := (float64(fr) - 0.5) * sy
			b.WriteString(fmt.Sprintf(`<circle cx="%.1f" cy="%.1f" r="1.4" fill="#111827"/>`, cx, cy))
		}
	}
	b.WriteString(`</g>`)
	return b.String()
}

type Result struct {
	Pages []string `json:"pages"` // A4 SVG strings (viewBox 0 0 794 1123)
	HTML  string   `json:"html"`  // print-ready standalone HTML document
}

func escXML(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func keyLabel(fifths int, isMinor bool) string {
	maj := [15]string{"bC", "bG", "bD", "bA", "bE", "bB", "F", "C", "G", "D", "A", "E", "B", "#F", "#C"}
	idx := fifths + 7
	if idx < 0 {
		idx = 0
	}
	if idx > 14 {
		idx = 14
	}
	k := maj[idx]
	if isMinor {
		return "1=" + k + " (小调)"
	}
	return "1=" + k
}

func keyRootAlter(fifths int, step byte) int {
	sharp := "FCGDAEB"
	flat := "BEADGCF"
	if fifths > 0 {
		for i := 0; i < fifths && i < 7; i++ {
			if sharp[i] == step {
				return 1
			}
		}
	} else if fifths < 0 {
		for i := 0; i < -fifths && i < 7; i++ {
			if flat[i] == step {
				return -1
			}
		}
	}
	return 0
}

func stepIdx(step string) int {
	if len(step) == 0 {
		return 0
	}
	switch step[0] {
	case 'C':
		return 0
	case 'D':
		return 1
	case 'E':
		return 2
	case 'F':
		return 3
	case 'G':
		return 4
	case 'A':
		return 5
	case 'B':
		return 6
	}
	return 0
}

func keyRootStepIdx(fifths int) int {
	// C=0, G=4, D=1, A=5, E=2, B=6, F=3
	return ((fifths * 4) % 7 + 7) % 7
}

// RenderSVG generates paginated A4 vector Jianpu (简谱) SVG pages from C core JSON AST.
func RenderSVG(astRaw json.RawMessage, opts Options) (*Result, error) {
	var doc AstDoc
	if err := json.Unmarshal(astRaw, &doc); err != nil {
		return nil, err
	}
	if opts.MeasuresPerRow <= 0 {
		opts.MeasuresPerRow = 4
	}
	w := AstWork{Title: "Untitled", MaxMeasure: 1, MaxCol: 16}
	if opts.WorkIdx >= 0 && opts.WorkIdx < len(doc.Works) {
		w = doc.Works[opts.WorkIdx]
	}
	var workSegs []AstTimeSeg
	for _, ts := range doc.TimeSegs {
		if ts.Work == opts.WorkIdx {
			if ts.MCols <= 0 {
				ts.MCols = 16
			}
			if ts.Beats <= 0 {
				ts.Beats = 4
			}
			if ts.BeatType <= 0 {
				ts.BeatType = 4
			}
			workSegs = append(workSegs, ts)
		}
	}
	sort.SliceStable(workSegs, func(i, j int) bool {
		if workSegs[i].StartCol != workSegs[j].StartCol {
			return workSegs[i].StartCol < workSegs[j].StartCol
		}
		return workSegs[i].MeasureBase < workSegs[j].MeasureBase
	})
	seg := AstTimeSeg{MCols: 16, Beats: 4, BeatType: 4, Accu: 4, Tempo: 120}
	if len(workSegs) > 0 {
		seg = workSegs[0]
	} else {
		workSegs = []AstTimeSeg{seg}
	}
	if seg.MCols <= 0 {
		seg.MCols = 16
	}
	if seg.Tempo <= 0 {
		seg.Tempo = 120
	}

	// Select voices
	var voices []AstVoice
	if len(opts.VoiceIndices) > 0 {
		want := map[int]bool{}
		for _, vi := range opts.VoiceIndices {
			want[vi] = true
		}
		for _, v := range doc.Voices {
			if !v.IsEmpty && v.WorkIdx == opts.WorkIdx && want[v.Index] {
				voices = append(voices, v)
			}
		}
	} else {
		for _, v := range doc.Voices {
			if !v.IsEmpty && v.WorkIdx == opts.WorkIdx && (v.IsMelody || v.IsHarmony) {
				voices = append(voices, v)
			}
		}
		if len(voices) == 0 {
			for _, v := range doc.Voices {
				if !v.IsEmpty && v.WorkIdx == opts.WorkIdx && len(voices) < 4 {
					voices = append(voices, v)
				}
			}
		}
	}
	if len(voices) == 0 {
		voices = append(voices, AstVoice{ID: "P0", NameZh: "旋律"})
	}

	// Precompute exact fractional note spans per voice (handles tuplets / subdivisions identically to AudioEngine)
	voiceSpans := make([][]noteSpan, len(voices))
	for vi := range voices {
		voiceSpans[vi] = computeNoteSpans(voices[vi].Notes)
	}

	totalMeasures := w.MaxMeasure
	if totalMeasures < 1 {
		totalMeasures = 1
	}

	const (
		pageW      = 794.0
		pageH      = 1123.0
		marginL    = 52.0
		marginR    = 38.0
		marginTop = 44.0
		marginBot = 46.0
		labelW    = 58.0
		sysGap    = 26.0
	)
	chordRowH := 18.0
	if opts.ShowFretboards {
		chordRowH = 42.0
	}
	hasAnyRuby := false
	if opts.ShowLyrics {
		for _, v := range voices {
			for _, nt := range v.Notes {
				if nt.LyricRuby != "" {
					hasAnyRuby = true
					break
				}
			}
			if hasAnyRuby {
				break
			}
		}
	}
	staffH := 56.0
	if hasAnyRuby {
		staffH = 66.0
	}
	contentW := pageW - marginL - marginR - labelW
	sysH := float64(len(voices))*staffH + sysGap
	if opts.ShowChords {
		sysH += chordRowH
	}

	var pages []string
	var cur strings.Builder
	pageNo := 0
	y := 0.0

	startPage := func() {
		pageNo++
		cur.Reset()
		cur.WriteString(fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %.0f %.0f" width="210mm" height="297mm" style="background:#ffffff;font-family:'Noto Sans SC','Microsoft YaHei','PingFang SC',sans-serif">`, pageW, pageH))
		cur.WriteString(`<defs><style>.jp-num{font-family:'JetBrains Mono','Consolas','Noto Sans SC',monospace;font-weight:600;fill:#111827}.jp-note{cursor:pointer}.jp-note:hover .jp-num{fill:#2563eb}.jp-note.jp-active .jp-num,.jp-note.jp-active circle,.jp-note.jp-active .jp-lyr{fill:#4f46e5 !important;font-weight:700}.jp-lyr{font-size:11px;fill:#1f2937}.jp-ruby{font-size:7.5px;fill:#4b5563;font-family:'Inter','Segoe UI',sans-serif}.jp-orn{font-size:9px;font-weight:700;font-style:italic;fill:#1f2937}.jp-chd{font-family:'Inter','Segoe UI',sans-serif;font-size:10.5px;font-weight:700;fill:#374151}.jp-meta{font-size:12px;fill:#374151}.jp-bar{stroke:#111827;stroke-width:1.1}.jp-ul{stroke:#111827;stroke-width:1.15;stroke-linecap:square}.jp-tie{fill:none;stroke:#111827;stroke-width:1}</style></defs>`)
		if pageNo == 1 {
			cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="72" text-anchor="middle" font-size="24" font-weight="700" fill="#111827">%s</text>`, pageW/2, escXML(w.Title)))
			if strings.TrimSpace(w.Author) != "" {
				cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="96" text-anchor="end" class="jp-meta">%s</text>`, pageW-marginR, escXML(w.Author)))
			}
			cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="98" class="jp-meta" font-weight="600">%s   %d/%d   %s</text>`,
				marginL, escXML(keyLabel(seg.Fifths, seg.IsMinor)), seg.Beats, seg.BeatType, escXML(formatTempoHeader(seg))))
			y = 122.0
		} else {
			cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="34" text-anchor="middle" font-size="11" fill="#6b7280">%s</text>`, pageW/2, escXML(w.Title)))
			y = marginTop + 14
		}
	}
	finishPage := func() {
		cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="10.5" fill="#6b7280">— %d —</text></svg>`,
			pageW/2, pageH-22, pageNo))
		pages = append(pages, cur.String())
	}

	type measureSpan struct {
		startCol    int
		endCol      int
		mcols       int
		beats       int
		beatType    int
		showTimeSig bool
		showKeySig  bool
		keyText     string
	}
	spans := make([]measureSpan, totalMeasures)
	{
		curCol := workSegs[0].StartCol
		si := 0
		prevB, prevBT := workSegs[0].Beats, workSegs[0].BeatType
		prevF, prevMin := workSegs[0].Fifths, workSegs[0].IsMinor
		for m := 0; m < totalMeasures; m++ {
			for si+1 < len(workSegs) && workSegs[si+1].MeasureBase <= m {
				si++
				if workSegs[si].StartCol > curCol && (workSegs[si].Beats != prevB || workSegs[si].BeatType != prevBT) {
					curCol = workSegs[si].StartCol
				}
			}
			curSeg := workSegs[si]
			mc := curSeg.MCols
			if mc <= 0 {
				mc = 16
			}
			endC := curCol + mc
			if si+1 < len(workSegs) && workSegs[si+1].MeasureBase == m+1 &&
				(workSegs[si+1].Beats != curSeg.Beats || workSegs[si+1].BeatType != curSeg.BeatType) &&
				workSegs[si+1].StartCol > curCol && workSegs[si+1].StartCol < endC {
				endC = workSegs[si+1].StartCol
			}
			changed := m > 0 && (curSeg.Beats != prevB || curSeg.BeatType != prevBT)
			keyChanged := m > 0 && (curSeg.Fifths != prevF || curSeg.IsMinor != prevMin)
			spans[m] = measureSpan{
				startCol:    curCol,
				endCol:      endC,
				mcols:       endC - curCol,
				beats:       curSeg.Beats,
				beatType:    curSeg.BeatType,
				showTimeSig: changed,
				showKeySig:  keyChanged,
				keyText:     keyLabel(curSeg.Fifths, curSeg.IsMinor),
			}
			prevB, prevBT = curSeg.Beats, curSeg.BeatType
			prevF, prevMin = curSeg.Fifths, curSeg.IsMinor
			curCol = endC
		}
	}

	startPage()
	mpr := opts.MeasuresPerRow
	refSysCols := float64(mpr * 16)
	if len(spans) > 0 {
		sumFirst := 0
		lim := mpr
		if lim > len(spans) {
			lim = len(spans)
		}
		for i := 0; i < lim; i++ {
			sumFirst += spans[i].mcols
		}
		if sumFirst > 0 && lim == mpr {
			refSysCols = float64(sumFirst)
		} else if seg.MCols > 0 {
			refSysCols = float64(mpr * seg.MCols)
		}
	}
	for mStart := 0; mStart < totalMeasures; mStart += mpr {
		if y+sysH > pageH-marginBot {
			finishPage()
			startPage()
		}
		mEnd := mStart + mpr
		if mEnd > totalMeasures {
			mEnd = totalMeasures
		}
		cLo := spans[mStart].startCol
		cHi := spans[mEnd-1].endCol
		nColsInSys := cHi - cLo
		if nColsInSys < 1 {
			nColsInSys = 1
		}
		colW := contentW / float64(nColsInSys)
		if mEnd-mStart < mpr && mStart > 0 {
			// Stretch short final system gently up to 1.25x for balanced engraving
			baseW := contentW / refSysCols
			if colW > baseW*1.25 {
				colW = baseW * 1.25
			}
		}
		sysX := marginL + labelW
		sysW := colW * float64(nColsInSys)

		// Measure number tag (placed cleanly at left gutter above voice labels to avoid colliding with beat-1 chords)
		cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="end" font-size="9.5" fill="#6b7280">%d</text>`,
			sysX-8, y+13, mStart+1))

		// Chords strip
		staffBaseY := y + 12
		if opts.ShowChords {
			for _, ch := range doc.Chords {
				if ch.Work != opts.WorkIdx || ch.IsNone || ch.Col < cLo || ch.Col >= cHi {
					continue
				}
				cx := sysX + float64(ch.Col-cLo)*colW + 4
				cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" class="jp-chd">%s</text>`, cx, y+13, escXML(ch.Raw)))
				if opts.ShowFretboards {
					if fb := renderGoMiniFretboard(ch.Raw, cx, y+21); fb != "" {
						cur.WriteString(fb)
					}
				}
			}
			staffBaseY += chordRowH
		}

		// Multi-voice left bracket
		if len(voices) > 1 {
			topY := staffBaseY + 6
			botY := staffBaseY + float64(len(voices)-1)*staffH + 26
			cur.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#111827" stroke-width="2"/>`,
				sysX-4, topY, sysX-4, botY))
		}

		for vi, v := range voices {
			vy := staffBaseY + float64(vi)*staffH
			noteY := vy + 22
			lbl := v.NameZh
			if lbl == "" {
				lbl = v.NameEn
			}
			if lbl == "" {
				lbl = v.ID
			}
			if len([]rune(lbl)) > 6 {
				lbl = string([]rune(lbl)[:6])
			}
			cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="end" font-size="10.5" fill="#374151">%s</text>`,
				sysX-9, noteY-1, escXML(lbl)))

			// Barlines + mid-score time signature changes (e.g. 7/8)
			for m := mStart; m <= mEnd; m++ {
				var bCol int
				if m < mEnd {
					bCol = spans[m].startCol
				} else {
					bCol = spans[mEnd-1].endCol
				}
				bx := sysX + float64(bCol-cLo)*colW
				if m == totalMeasures {
					cur.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#111827" stroke-width="1"/>`, bx-3.5, vy+7, bx-3.5, vy+27))
					cur.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#111827" stroke-width="2.6"/>`, bx, vy+7, bx, vy+27))
				} else {
					cur.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" class="jp-bar"/>`, bx, vy+7, bx, vy+27))
				}
				if m < mEnd && vi == 0 {
					badgeX := bx + 1.5
					if spans[m].showTimeSig {
						cur.WriteString(fmt.Sprintf(`<rect x="%.1f" y="%.1f" width="21" height="12" rx="2.5" fill="#eef2ff" stroke="#6366f1" stroke-width="0.6"/>`, badgeX, vy-7.5))
						cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="8" font-weight="700" fill="#4338ca">%d/%d</text>`, badgeX+10.5, vy+1.5, spans[m].beats, spans[m].beatType))
						badgeX += 23
					}
					if spans[m].showKeySig {
						kw := float64(len([]rune(spans[m].keyText)))*6.5 + 6.0
						if kw < 24.0 {
							kw = 24.0
						}
						cur.WriteString(fmt.Sprintf(`<rect x="%.1f" y="%.1f" width="%.1f" height="12" rx="2.5" fill="#ecfdf5" stroke="#10b981" stroke-width="0.6"/>`, badgeX, vy-7.5, kw))
						cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="8" font-weight="700" fill="#047857">%s</text>`, badgeX+kw/2, vy+1.5, escXML(spans[m].keyText)))
					}
				}
			}

			// Render non-chord notes inside [cLo, cHi)
			type ulSpan struct {
				x1, x2  float64
				lines   int
				measure int
				beat    int
				grpID   int
			}
			type tupletBrk struct {
				tmActual int
				count    int
				x1, x2   float64
				topY     float64
			}
			var uls []ulSpan
			tupletMap := map[int]*tupletBrk{}
			var tupletOrder []int

			for _, sp := range voiceSpans[vi] {
				nt := sp.nt
				if nt.IsChord || sp.startColF >= float64(cHi)-1e-6 || sp.endColF <= float64(cLo)+1e-6 {
					continue
				}
				visStartF := sp.startColF
				visEndF := sp.endColF
				if visStartF < float64(cLo) {
					visStartF = float64(cLo)
				}
				if visEndF > float64(cHi) {
					visEndF = float64(cHi)
				}
				visDurF := visEndF - visStartF
				if visDurF <= 1e-6 {
					continue
				}

				isFracGrp := nt.GrpID > 0 && (nt.TmActual > 0 || nt.DurDen > 1)
				var nx float64
				if isFracGrp {
					nx = sysX + (visStartF-float64(cLo))*colW + (visDurF*colW)*0.5
				} else {
					nx = sysX + (visStartF-float64(cLo))*colW + math.Max(4, colW*0.42)
				}

				curSeg := activeSegAtCol(workSegs, nt.Col)
				curRootSI := keyRootStepIdx(curSeg.Fifths)

				// Movable-do digit & relative octave dots (C4-centered in key)
				dig := "0"
				octDiff := 0
				accStr := ""
				if nt.TieStop {
					dig = "—"
				} else if !nt.IsRest {
					si := stepIdx(nt.Step)
					solm := ((si-curRootSI)%7+7)%7 + 1
					dig = fmt.Sprintf("%d", solm)
					baseOct := 4
					if si < curRootSI {
						octDiff = nt.Octave - (baseOct + 1)
					} else {
						octDiff = nt.Octave - baseOct
					}
					if len(nt.Step) > 0 {
						diatAl := keyRootAlter(curSeg.Fifths, nt.Step[0])
						delta := nt.Alter - diatAl
						if nt.Degree == 0 {
							delta = nt.Alter
						}
						switch {
						case delta >= 2:
							accStr = "𝄪"
						case delta == 1:
							accStr = "♯"
						case delta == -1:
							accStr = "♭"
						case delta <= -2:
							accStr = "𝄫"
						}
					}
				}

				srcColAttr := nt.Col
				if nt.SrcCol >= 0 && (nt.SrcCol > 0 || nt.Col == 0) {
					srcColAttr = nt.SrcCol
				}
				durSpan := nt.Dur
				if durSpan < 1 {
					durSpan = 1
				}
				cur.WriteString(fmt.Sprintf(`<g class="jp-note" data-line="%d" data-col="%d" data-end-col="%d" data-src-col="%d" data-voice="%d">`,
					v.Line, nt.Col, nt.Col+durSpan, srcColAttr, v.Index))
				if accStr != "" {
					accOff := 7.6
					if isFracGrp {
						accOff = 6.2
					}
					cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="8" fill="#111827">%s</text>`, nx-accOff, noteY-6.2, accStr))
				}
				cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="14.5" class="jp-num">%s</text>`, nx, noteY, dig))

				// Determine written duration underlines / dot / prolongation dashes (1 quarter = 4 cols)
				qRatio := visDurF / 4.0
				if nt.DurNum > 0 && nt.DurDen > 0 && (nt.TmActual > 0 || nt.DurDen > 1) {
					qRatio = float64(nt.DurNum) / (60.0 * float64(nt.DurDen))
				}
				qWritten := qRatio
				if nt.TmActual > 0 && nt.TmNormal > 0 {
					qWritten = qRatio * float64(nt.TmActual) / float64(nt.TmNormal)
				}
				nUL := 0
				hasDot := false
				if qWritten <= 0.16 {
					nUL = 3
				} else if qWritten <= 0.30 {
					nUL = 2
				} else if qWritten <= 0.42 {
					nUL = 2
					hasDot = true
				} else if qWritten <= 0.60 {
					nUL = 1
				} else if qWritten <= 0.85 {
					nUL = 1
					hasDot = true
				} else if math.Abs(qWritten-1.5) < 0.08 {
					hasDot = true
				}
				if hasDot {
					cur.WriteString(fmt.Sprintf(`<circle cx="%.1f" cy="%.1f" r="1.4" fill="#111827"/>`, nx+7.5, noteY-4))
				}
				if nUL > 0 {
					mIdx := mStart
					for m := mStart; m < mEnd; m++ {
						if visStartF >= float64(spans[m].startCol)-1e-6 && visStartF < float64(spans[m].endCol)-1e-6 {
							mIdx = m
							break
						}
					}
					mSpan := spans[mIdx]
					beatCols := 4.0
					if mSpan.beatType == 8 && mSpan.beats >= 3 && mSpan.beats%3 == 0 {
						beatCols = 6.0
					} else if curSeg.Accu > 0 {
						beatCols = float64(curSeg.Accu)
					}
					beatIdx := int(math.Floor((visStartF - float64(mSpan.startCol) + 1e-6) / beatCols))
					halfW := 5.2
					if isFracGrp {
						halfW = math.Min(5.2, math.Max(3.2, visDurF*colW*0.42))
					}
					uls = append(uls, ulSpan{x1: nx - halfW, x2: nx + halfW, lines: nUL, measure: mIdx, beat: beatIdx, grpID: nt.GrpID})
				}
				// Prolongation dashes '-' for half / dotted-half / whole notes
				if !nt.IsRest && !isFracGrp && visDurF >= 7.9 {
					visDurI := int(math.Round(visDurF))
					nDash := visDurI/4 - 1
					if math.Abs(qWritten-1.5) < 0.08 {
						nDash = 0
					}
					for d := 1; d <= nDash; d++ {
						dx := sysX + (visStartF-float64(cLo)+float64(d*4))*colW + colW*0.42
						if dx < sysX+sysW-4 {
							cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="14" class="jp-num">-</text>`, dx, noteY-1))
						}
					}
				}

				// High octave dots
				highDots := 0
				for d := 0; d < octDiff && d < 3; d++ {
					cur.WriteString(fmt.Sprintf(`<circle cx="%.1f" cy="%.1f" r="1.35" fill="#111827"/>`, nx, noteY-14-float64(d)*4))
					highDots = d + 1
				}
				// Low octave dots (clear of underlines)
				lowBase := noteY + 5 + float64(nUL)*3.4
				for d := 0; d < -octDiff && d < 3; d++ {
					cur.WriteString(fmt.Sprintf(`<circle cx="%.1f" cy="%.1f" r="1.35" fill="#111827"/>`, nx, lowBase+float64(d)*4))
				}

				// Track tuplet bracket span across all notes in the group
				if nt.GrpID > 0 && nt.TmActual > 0 {
					noteTopY := noteY - 14.5
					if highDots > 0 {
						noteTopY = noteY - 14 - float64(highDots-1)*4 - 4.5
					}
					bx1 := nx - math.Min(5.5, math.Max(3.5, visDurF*colW*0.4))
					bx2 := nx + math.Min(5.5, math.Max(3.5, visDurF*colW*0.4))
					if tb, ok := tupletMap[nt.GrpID]; ok {
						if bx1 < tb.x1 {
							tb.x1 = bx1
						}
						if bx2 > tb.x2 {
							tb.x2 = bx2
						}
						if noteTopY < tb.topY {
							tb.topY = noteTopY
						}
						tb.count++
					} else {
						tupletMap[nt.GrpID] = &tupletBrk{tmActual: nt.TmActual, count: 1, x1: bx1, x2: bx2, topY: noteTopY}
						tupletOrder = append(tupletOrder, nt.GrpID)
					}
				}
				// Tie arc
				if nt.TieStart {
					tx2 := math.Min(sysX+sysW, sysX+(visEndF-float64(cLo))*colW)
					if tx2 <= nx+4 {
						tx2 = math.Min(sysX+sysW, nx+visDurF*colW)
					}
					cur.WriteString(fmt.Sprintf(`<path d="M %.1f %.1f Q %.1f %.1f %.1f %.1f" class="jp-tie"/>`,
						nx+3, noteY-12, (nx+tx2)/2, noteY-19, tx2-2, noteY-12))
				}
				// Grace notes (v1.5.0; convert absolute degree=300 to movable-do)
				if len(nt.Graces) > 0 && sp.startColF >= float64(cLo)-1e-6 {
					var gb strings.Builder
					for _, g := range nt.Graces {
						gStep := g.Step
						if gStep == "" {
							gStep = "C"
						}
						gSI := stepIdx(gStep)
						mDeg := g.Degree
						if mDeg < 1 || mDeg > 8 {
							mDeg = (((gSI - curRootSI) % 7) + 7)%7 + 1
						}
						if g.Step != "" {
							diff := g.Alter - keyRootAlter(curSeg.Fifths, gStep[0])
							switch {
							case diff == 1:
								gb.WriteString("♯")
							case diff == -1:
								gb.WriteString("♭")
							case diff >= 2:
								gb.WriteString("𝄪")
							case diff <= -2:
								gb.WriteString("𝄫")
							}
						}
						gb.WriteString(fmt.Sprintf("%d", mDeg))
					}
					gx := nx - 11.5
					if nt.GraceKind == "after" {
						gx = nx + 10.5
					}
					cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="8.5" class="jp-num">%s</text>`,
						gx, noteY-7.5, escXML(gb.String())))
					if nt.GraceKind == "acciaccatura" {
						cur.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#111827" stroke-width="0.8"/>`,
							gx-4, noteY-6.5, gx+4, noteY-12.5))
					}
				}
				// Ornaments (v1.5.0)
				if len(nt.Ornaments) > 0 && sp.startColF >= float64(cLo)-1e-6 {
					var obs []string
					for _, o := range nt.Ornaments {
						switch o {
						case "trill":
							if nt.TrillAlter == 2 {
								obs = append(obs, "tr♮")
							} else if nt.TrillAlter > 0 {
								obs = append(obs, "tr♯")
							} else if nt.TrillAlter < 0 {
								obs = append(obs, "tr♭")
							} else {
								obs = append(obs, "tr")
							}
						case "mordent":
							obs = append(obs, "∿")
						case "inverted-mordent":
							obs = append(obs, "∿̵")
						case "turn":
							obs = append(obs, "∽")
						case "inverted-turn":
							obs = append(obs, "∽̵")
						case "arpeggio", "arpeggio-up":
							obs = append(obs, "𝆃")
						case "arpeggio-down":
							obs = append(obs, "↓𝆃")
						case "glissando":
							obs = append(obs, "〰")
						case "staccato":
							obs = append(obs, "▼")
						case "tenuto":
							obs = append(obs, "—")
						case "accent":
							obs = append(obs, ">")
						case "marcato":
							obs = append(obs, "^")
						}
					}
					if len(obs) > 0 {
						oy := noteY - 16 - float64(highDots)*4
						cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" class="jp-orn">%s</text>`,
							nx, oy, escXML(strings.Join(obs, " "))))
					}
				}
				// Lyric syllable + ruby pronunciation superscript (v1.5.0)
				if opts.ShowLyrics && sp.startColF >= float64(cLo)-1e-6 {
					lyr := ""
					if nt.Lyric != nil {
						lyr = *nt.Lyric
					} else if nt.TieLyric {
						lyr = "—"
					}
					if lyr != "" {
						rubyY := noteY + 21
						lyrY := noteY + 25
						if hasAnyRuby {
							lyrY = noteY + 32
						}
						if nt.LyricRuby != "" {
							cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" class="jp-ruby">%s</text>`,
								nx, rubyY, escXML(nt.LyricRuby)))
						}
						cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" class="jp-lyr">%s</text>`,
							nx, lyrY, escXML(lyr)))
					}
				}
				cur.WriteString(`</g>`)
			}

			// Draw engraved tuplet brackets with centered numeral
			for _, gid := range tupletOrder {
				tb := tupletMap[gid]
				if tb.x2-tb.x1 < 6 {
					continue
				}
				by := tb.topY - 3.0
				mid := (tb.x1 + tb.x2) * 0.5
				gap := 6.0
				var p strings.Builder
				p.WriteString(fmt.Sprintf("M %.1f %.1f L %.1f %.1f", tb.x1, by+3.2, tb.x1, by))
				if mid-gap > tb.x1+1.5 {
					p.WriteString(fmt.Sprintf(" L %.1f %.1f", mid-gap, by))
				}
				if tb.x2-1.5 > mid+gap {
					p.WriteString(fmt.Sprintf(" M %.1f %.1f L %.1f %.1f", mid+gap, by, tb.x2, by))
				} else {
					p.WriteString(fmt.Sprintf(" M %.1f %.1f", tb.x2, by))
				}
				p.WriteString(fmt.Sprintf(" L %.1f %.1f", tb.x2, by+3.2))
				cur.WriteString(fmt.Sprintf(`<path d="%s" fill="none" stroke="#374151" stroke-width="0.9"/>`, p.String()))
				dispNum := tb.tmActual
				if tb.count > tb.tmActual && tb.count%tb.tmActual == 0 {
					dispNum = tb.count
				}
				cur.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="8.5" font-weight="700" font-style="italic" fill="#374151">%d</text>`,
					mid, by+2.8, dispNum))
			}

			// Draw beamed duration underlines grouped by tuplet group or beat
			for lvl := 1; lvl <= 3; lvl++ {
				ly := noteY + 3.2 + float64(lvl-1)*3.2
				i := 0
				for i < len(uls) {
					if uls[i].lines < lvl {
						i++
						continue
					}
					j := i
					for j+1 < len(uls) && uls[j+1].lines >= lvl && uls[j+1].measure == uls[i].measure &&
						((uls[i].grpID > 0 && uls[j+1].grpID == uls[i].grpID) ||
							(uls[i].grpID == 0 && uls[j+1].grpID == 0 && uls[j+1].beat == uls[i].beat)) {
						j++
					}
					cur.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" class="jp-ul"/>`,
						uls[i].x1, ly, uls[j].x2, ly))
					i = j + 1
				}
			}
		}
		y += sysH
	}
	finishPage()

	var html strings.Builder
	html.WriteString("<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"UTF-8\"><title>")
	html.WriteString(escXML(w.Title))
	html.WriteString("</title><style>@page{size:A4 portrait;margin:0}body{margin:0;background:#e5e7eb;display:flex;flex-direction:column;align-items:center;gap:16px;padding:16px}.page{box-shadow:0 4px 18px rgba(0,0,0,.15);background:#fff;line-height:0}@media print{body{background:#fff;padding:0;gap:0}.page{box-shadow:none;page-break-after:always}.page:last-child{page-break-after:auto}}</style></head><body>")
	for _, pg := range pages {
		html.WriteString("<div class=\"page\">")
		html.WriteString(pg)
		html.WriteString("</div>")
	}
	html.WriteString("</body></html>")

	return &Result{Pages: pages, HTML: html.String()}, nil
}

// FindHeadlessBrowser locates Edge or Chrome for vector HTML/SVG -> PDF printing.
func FindHeadlessBrowser() string {
	candidates := []string{
		`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
		`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
		`C:\Program Files\Google\Chrome\Application\chrome.exe`,
		`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
		`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
		`/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	for _, name := range []string{"msedge", "google-chrome", "chromium", "chromium-browser"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	return ""
}

// ExportPDF renders Jianpu HTML+SVG pages to a vector A4 PDF via headless Edge/Chrome.
func ExportPDF(ctx context.Context, astRaw json.RawMessage, opts Options, outPDF string) error {
	res, err := RenderSVG(astRaw, opts)
	if err != nil {
		return err
	}
	browser := FindHeadlessBrowser()
	if browser == "" {
		return fmt.Errorf("未找到 Edge/Chrome 无头浏览器；请在前端预览页使用原生打印导出矢量 PDF")
	}
	tmpDir, err := os.MkdirTemp("", "tymp-jp-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmpDir)
	htmlPath := filepath.Join(tmpDir, "score.html")
	if err := os.WriteFile(htmlPath, []byte(res.HTML), 0o644); err != nil {
		return err
	}
	absOut, err := filepath.Abs(outPDF)
	if err != nil {
		absOut = outPDF
	}
	fileURL := "file:///" + filepath.ToSlash(htmlPath)
	cmd := exec.CommandContext(ctx, browser,
		"--headless=new", "--disable-gpu", "--no-pdf-header-footer",
		"--print-to-pdf="+absOut, fileURL)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("headless PDF export failed: %w (%s)", err, strings.TrimSpace(out.String()))
	}
	if _, err := os.Stat(absOut); err != nil {
		return fmt.Errorf("PDF output missing after headless print: %w", err)
	}
	return nil
}

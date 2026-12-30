package converter

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	SVQuarterBlicks  int64 = 705600000
	SVCol16Blicks    int64 = 176400000
	MaxSvpFileBytes        = 64 << 20
	svpHeadWidth           = 64
)

// SvpImportOptions controls how a Synthesizer V (.svp) project is converted to `.tymp`.
type SvpImportOptions struct {
	// 0-based indices into the sorted vocal (non-instrumental) track list, in desired output order.
	// Index 0 becomes Lead Vocal (LV); subsequent entries become Harmony voices.
	// Empty means import all unmuted vocal tracks (or all vocal tracks if all are muted).
	TrackIndices       []int  `json:"trackIndices,omitempty"`
	IncludeMutedTracks bool   `json:"includeMutedTracks,omitempty"`
	KeyMode            string `json:"keyMode,omitempty"` // "auto" | "svp" | "detect" | "manual"
	ManualKey          string `json:"manualKey,omitempty"`
	PreferFlat         *bool  `json:"preferFlat,omitempty"`
	Grid               int    `json:"grid,omitempty"` // 16 (default) or 8
	DetectTriplets     *bool  `json:"detectTriplets,omitempty"`
	SkipBreathNotes    *bool  `json:"skipBreathNotes,omitempty"`
	PreservePhonemes   *bool  `json:"preservePhonemes,omitempty"`
	SnapMicroGaps      *bool  `json:"snapMicroGaps,omitempty"`
	Title              string `json:"title,omitempty"`
	TargetPath         string `json:"targetPath,omitempty"`
}

// SvpKeyEstimate describes a musical key (either declared in `.svp` or estimated via Krumhansl-Schmuckler).
type SvpKeyEstimate struct {
	Key        string  `json:"key"`        // Canonical .tymp key token e.g. "C", "bA", "#Fm"
	Label      string  `json:"label"`      // Human-friendly label e.g. "bA 大调 (Ab Major)"
	Fifths     int     `json:"fifths"`     // [-7..+7]
	IsMinor    bool    `json:"isMinor"`    // true if minor
	Confidence float64 `json:"confidence"` // 0..1 (1.0 when explicitly declared)
}

// SvpTrackSummary summarizes one vocal track found in an `.svp` project for preview/selection.
type SvpTrackSummary struct {
	Index          int    `json:"index"`          // 0-based vocal track index
	RawTrackIndex  int    `json:"rawTrackIndex"`  // original index in tracks[]
	Name           string `json:"name"`           // track display name
	NoteCount      int    `json:"noteCount"`      // pitched non-muted, non-breath note count
	RawNoteCount   int    `json:"rawNoteCount"`   // total raw notes before breath/mute filtering
	BreathCount    int    `json:"breathCount"`    // breath/silence placeholder note count
	Muted          bool   `json:"muted"`          // track or mainRef muted
	Language       string `json:"language"`       // database.language if present
	VoicebankName  string `json:"voicebankName"`  // database.name if present
	LyricPreview   string `json:"lyricPreview"`   // first ~24 lyric syllables preview
	DeclaredScale  string `json:"declaredScale"`  // e.g. "bA" or ""
	HasPhonemes    bool   `json:"hasPhonemes"`    // whether track has explicit phoneme overrides
	RecommendedUse bool   `json:"recommendedUse"` // default checked state in UI
}

// SvpMeterSummary describes a meter segment in the project.
type SvpMeterSummary struct {
	BarIndex    int `json:"barIndex"`
	Col         int `json:"col"`
	Numerator   int `json:"numerator"`
	Denominator int `json:"denominator"`
}

// SvpTempoSummary describes a tempo event in the project.
type SvpTempoSummary struct {
	Col int     `json:"col"`
	BPM float64 `json:"bpm"`
}

// SvpInspectResult is returned by InspectSvpBytes/InspectSvpLocal for instant UI preview.
type SvpInspectResult struct {
	FileName           string            `json:"fileName"`
	Title              string            `json:"title"`
	Version            int               `json:"version"`
	TotalBars          int               `json:"totalBars"`
	SkippedAudioTracks int               `json:"skippedAudioTracks"`
	Tracks             []SvpTrackSummary `json:"tracks"`
	Meters             []SvpMeterSummary `json:"meters"`
	Tempos             []SvpTempoSummary `json:"tempos"`
	DeclaredKey        *SvpKeyEstimate   `json:"declaredKey,omitempty"`
	DetectedKey        SvpKeyEstimate    `json:"detectedKey"`
	RecommendedKey     SvpKeyEstimate    `json:"recommendedKey"`
	Warnings           []string          `json:"warnings"`
}

// SvpConvertResult holds the generated `.tymp` document and detailed conversion statistics.
type SvpConvertResult struct {
	TympText           string   `json:"tympText"`
	Log                string   `json:"log"`
	KeyUsed            string   `json:"keyUsed"`
	TrackCount         int      `json:"trackCount"`
	NoteCount          int      `json:"noteCount"`
	TripletCount       int      `json:"tripletCount"`
	AutoSplitCount     int      `json:"autoSplitCount"`
	SkippedAudioTracks int      `json:"skippedAudioTracks"`
	SkippedBreathNotes int      `json:"skippedBreathNotes"`
	SkippedMutedNotes  int      `json:"skippedMutedNotes"`
	DroppedOverlaps    int      `json:"droppedOverlaps"`
	ThinnedTempos      int      `json:"thinnedTempos"`
	Warnings           []string `json:"warnings"`
}

// --- Raw JSON schema (tolerant across SV1 v100-142 and SV2 v150-196+) ---

type svpRawProject struct {
	Version int `json:"version"`
	Time    struct {
		Meter []svpRawMeter `json:"meter"`
		Tempo []svpRawTempo `json:"tempo"`
	} `json:"time"`
	Library      []svpRawGroup `json:"library"`
	Tracks       []svpRawTrack `json:"tracks"`
	RenderConfig struct {
		Filename string `json:"filename"`
	} `json:"renderConfig"`
}

type svpRawMeter struct {
	Index       int `json:"index"`
	Numerator   int `json:"numerator"`
	Denominator int `json:"denominator"`
}

type svpRawTempo struct {
	Position float64 `json:"position"`
	BPM      float64 `json:"bpm"`
}

type svpRawScale struct {
	Type string `json:"type"`
	Root string `json:"root"`
}

type svpRawNote struct {
	Onset       float64 `json:"onset"`
	Duration    float64 `json:"duration"`
	Pitch       int     `json:"pitch"`
	Lyrics      string  `json:"lyrics"`
	Phonemes    string  `json:"phonemes"`
	MusicalType string  `json:"musicalType"`
	Attributes  struct {
		Muted bool `json:"muted"`
	} `json:"attributes"`
}

type svpRawGroup struct {
	UUID         string       `json:"uuid"`
	Name         string       `json:"name"`
	MusicalScale *svpRawScale `json:"musicalScale"`
	Notes        []svpRawNote `json:"notes"`
}

type svpRawGroupRef struct {
	UUID               string   `json:"uuid"`
	GroupID            string   `json:"groupID"`
	BlickAbsoluteBegin float64  `json:"blickAbsoluteBegin"`
	BlickAbsoluteEnd   *float64 `json:"blickAbsoluteEnd"`
	BlickOffset        float64  `json:"blickOffset"`
	PitchOffset        int      `json:"pitchOffset"`
	Mute               bool     `json:"mute"`
	IsInstrumental     bool     `json:"isInstrumental"`
	Audio              *struct {
		Filename string `json:"filename"`
	} `json:"audio"`
	Database *struct {
		Name     string `json:"name"`
		Language string `json:"language"`
		Phoneset string `json:"phoneset"`
	} `json:"database"`
}

type svpRawTrack struct {
	Name      string `json:"name"`
	DispOrder *int   `json:"dispOrder"`
	Mixer     struct {
		Mute        bool    `json:"mute"`
		Solo        bool    `json:"solo"`
		GainDecibel float64 `json:"gainDecibel"`
		Pan         float64 `json:"pan"`
	} `json:"mixer"`
	MainGroup svpRawGroup      `json:"mainGroup"`
	MainRef   svpRawGroupRef   `json:"mainRef"`
	Groups    []svpRawGroupRef `json:"groups"`
}

// --- Internal normalized representations ---

type svpFlatNote struct {
	onset    int64
	end      int64
	pitch    int
	lyrics   string
	phonemes string
	muted    bool
	isBreath bool
	seq      int
}

type svpParsedTrack struct {
	index         int
	rawIndex      int
	name          string
	muted         bool
	language      string
	voicebankName string
	declaredScale *svpRawScale
	rawNotes      []svpFlatNote
	hasPhonemes   bool
}

type svpMeterSeg struct {
	barIndex   int
	num        int
	den        int
	barCols    int
	barBlicks  int64
	startCol   int
	startBlick int64
}

type svpKeySpec struct {
	keyToken string // e.g. "C", "bA", "#Fm"
	label    string
	rootIdx  int // 0=C .. 6=B
	rootStep byte
	rootAlt  int // -1, 0, +1
	isMinor  bool
	fifths   int
}

type svpParsedDoc struct {
	fileName           string
	title              string
	version            int
	tracks             []svpParsedTrack
	skippedAudioTracks int
	meters             []svpMeterSeg
	tempos             []SvpTempoSummary
	warnings           []string
	maxNoteBlick       int64
}

// ParsePartsOption parses a 1-based comma-separated parts string (e.g. "1,2") into 0-based indices.
func ParsePartsOption(parts string) []int {
	parts = strings.TrimSpace(parts)
	if parts == "" {
		return nil
	}
	seen := make(map[int]bool)
	var out []int
	for _, tok := range strings.Split(parts, ",") {
		v, err := strconv.Atoi(strings.TrimSpace(tok))
		if err != nil || v < 1 {
			continue
		}
		idx := v - 1
		if !seen[idx] {
			seen[idx] = true
			out = append(out, idx)
		}
	}
	return out
}

func svpBoolOpt(p *bool, def bool) bool {
	if p == nil {
		return def
	}
	return *p
}

func cleanSvpJSONBytes(data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, fmt.Errorf("SVP 文件为空（0 字节），已拒绝导入")
	}
	if len(data) > MaxSvpFileBytes {
		return nil, fmt.Errorf("SVP 文件超过 64 MiB 上限，已拒绝导入")
	}
	// Strip UTF-8 BOM
	if len(data) >= 3 && data[0] == 0xEF && data[1] == 0xBB && data[2] == 0xBF {
		data = data[3:]
	}
	// Strip leading/trailing whitespace and NUL bytes (SV1/SV2 famously append trailing \x00!)
	data = bytes.Trim(data, "\x00 \t\r\n")
	if len(data) == 0 || data[0] != '{' {
		return nil, fmt.Errorf("无效的 .svp 文件：内容不是有效的 Synthesizer V JSON 工程")
	}
	return data, nil
}

func isSvpBreathLyric(lyric string) bool {
	s := strings.ToLower(strings.TrimSpace(lyric))
	switch s {
	case "br", "sil", "sp", "ap", "pau":
		return true
	default:
		return false
	}
}

func svpRoundInt64(v float64) int64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return int64(math.Round(v))
}

func parseSvpDocument(data []byte, fallbackName string) (*svpParsedDoc, error) {
	clean, err := cleanSvpJSONBytes(data)
	if err != nil {
		return nil, err
	}
	var raw svpRawProject
	if err := json.Unmarshal(clean, &raw); err != nil {
		return nil, fmt.Errorf("解析 .svp JSON 失败: %w", err)
	}
	if raw.Tracks == nil {
		return nil, fmt.Errorf("无效的 .svp 工程：缺少 tracks 字段")
	}

	doc := &svpParsedDoc{
		fileName: filepath.Base(fallbackName),
		version:  raw.Version,
	}
	title := strings.TrimSpace(raw.RenderConfig.Filename)
	if title == "" || strings.EqualFold(title, "untitled") {
		base := filepath.Base(fallbackName)
		title = strings.TrimSuffix(base, filepath.Ext(base))
	}
	title = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' {
			return ' '
		}
		return r
	}, strings.TrimSpace(title))
	if title == "" {
		title = "SVP 导入作品"
	}
	doc.title = title

	// Build library map by UUID
	libMap := make(map[string]*svpRawGroup, len(raw.Library))
	for i := range raw.Library {
		g := &raw.Library[i]
		if g.UUID != "" {
			libMap[g.UUID] = g
		}
	}

	// Sort tracks by (dispOrder, origIdx) stably
	type indexedTrack struct {
		origIdx int
		order   int
		tr      *svpRawTrack
	}
	ordered := make([]indexedTrack, len(raw.Tracks))
	for i := range raw.Tracks {
		ord := i
		if raw.Tracks[i].DispOrder != nil {
			ord = *raw.Tracks[i].DispOrder
		}
		ordered[i] = indexedTrack{origIdx: i, order: ord, tr: &raw.Tracks[i]}
	}
	sort.SliceStable(ordered, func(i, j int) bool {
		if ordered[i].order != ordered[j].order {
			return ordered[i].order < ordered[j].order
		}
		return ordered[i].origIdx < ordered[j].origIdx
	})

	collectGroupNotes := func(notes []svpRawNote, ref svpRawGroupRef, dst *[]svpFlatNote, seq *int) {
		bOff := svpRoundInt64(ref.BlickOffset)
		pOff := ref.PitchOffset
		hasClip := ref.BlickAbsoluteEnd != nil && *ref.BlickAbsoluteEnd >= 0 && *ref.BlickAbsoluteEnd > ref.BlickAbsoluteBegin
		clipBegin := svpRoundInt64(ref.BlickAbsoluteBegin)
		clipEnd := int64(0)
		if hasClip {
			clipEnd = svpRoundInt64(*ref.BlickAbsoluteEnd)
		}
		for _, n := range notes {
			dur := svpRoundInt64(n.Duration)
			if dur <= 0 {
				continue
			}
			onset := svpRoundInt64(n.Onset) + bOff
			end := onset + dur
			if hasClip {
				if end <= clipBegin || onset >= clipEnd {
					continue
				}
				if onset < clipBegin {
					onset = clipBegin
				}
				if end > clipEnd {
					end = clipEnd
				}
			}
			if end <= 0 {
				continue
			}
			if onset < 0 {
				onset = 0
			}
			if end <= onset {
				continue
			}
			pitch := n.Pitch + pOff
			if pitch <= 0 {
				continue
			}
			if pitch < 12 {
				pitch = 12
			}
			if pitch > 119 {
				pitch = 119
			}
			lyr := strings.TrimSpace(n.Lyrics)
			*seq++
			*dst = append(*dst, svpFlatNote{
				onset:    onset,
				end:      end,
				pitch:    pitch,
				lyrics:   lyr,
				phonemes: strings.TrimSpace(n.Phonemes),
				muted:    n.Attributes.Muted,
				isBreath: isSvpBreathLyric(lyr),
				seq:      *seq,
			})
		}
	}

	vocalIdx := 0
	for _, it := range ordered {
		tr := it.tr
		isAudio := tr.MainRef.IsInstrumental ||
			(tr.MainRef.Audio != nil && strings.TrimSpace(tr.MainRef.Audio.Filename) != "")

		var flat []svpFlatNote
		seq := 0
		var declScale *svpRawScale
		if tr.MainGroup.MusicalScale != nil && strings.TrimSpace(tr.MainGroup.MusicalScale.Root) != "" {
			declScale = tr.MainGroup.MusicalScale
		}
		if !tr.MainRef.IsInstrumental {
			collectGroupNotes(tr.MainGroup.Notes, tr.MainRef, &flat, &seq)
		}
		for _, gref := range tr.Groups {
			if gref.IsInstrumental || gref.Mute {
				continue
			}
			grp, ok := libMap[gref.GroupID]
			if !ok {
				continue
			}
			if declScale == nil && grp.MusicalScale != nil && strings.TrimSpace(grp.MusicalScale.Root) != "" {
				declScale = grp.MusicalScale
			}
			collectGroupNotes(grp.Notes, gref, &flat, &seq)
		}

		if isAudio && len(flat) == 0 {
			doc.skippedAudioTracks++
			continue
		}
		// Skip empty placeholder non-vocal tracks with audio references
		if len(flat) == 0 && len(tr.Groups) > 0 {
			allAudioRefs := true
			for _, gref := range tr.Groups {
				if !gref.IsInstrumental && (gref.Audio == nil || strings.TrimSpace(gref.Audio.Filename) == "") {
					allAudioRefs = false
					break
				}
			}
			if allAudioRefs {
				doc.skippedAudioTracks++
				continue
			}
		}

		hasPh := false
		for _, n := range flat {
			if n.end > doc.maxNoteBlick {
				doc.maxNoteBlick = n.end
			}
			if n.phonemes != "" {
				hasPh = true
			}
		}

		name := strings.TrimSpace(tr.Name)
		if name == "" {
			name = fmt.Sprintf("Track %d", vocalIdx+1)
		}
		lang, vb := "", ""
		if tr.MainRef.Database != nil {
			lang = strings.TrimSpace(tr.MainRef.Database.Language)
			vb = strings.TrimSpace(tr.MainRef.Database.Name)
		}
		doc.tracks = append(doc.tracks, svpParsedTrack{
			index:         vocalIdx,
			rawIndex:      it.origIdx,
			name:          name,
			muted:         tr.Mixer.Mute || tr.MainRef.Mute,
			language:      lang,
			voicebankName: vb,
			declaredScale: declScale,
			rawNotes:      flat,
			hasPhonemes:   hasPh,
		})
		vocalIdx++
	}

	// Build meter segments
	doc.meters = buildSvpMeterSegments(raw.Time.Meter, &doc.warnings)
	// Build normalized tempo list
	doc.tempos = buildSvpTempoList(raw.Time.Tempo)

	return doc, nil
}

func buildSvpMeterSegments(rawMeters []svpRawMeter, warnings *[]string) []svpMeterSeg {
	cands := make([]svpRawMeter, 0, len(rawMeters)+1)
	for _, m := range rawMeters {
		if m.Index < 0 {
			m.Index = 0
		}
		num, den := m.Numerator, m.Denominator
		if num <= 0 {
			num = 4
		}
		if num > 64 {
			num = 64
		}
		switch den {
		case 1, 2, 4, 8, 16, 32:
		default:
			if warnings != nil {
				*warnings = append(*warnings, fmt.Sprintf("小节 %d 拍号 %d/%d 分母非常规，已回退为 4/4", m.Index+1, m.Numerator, m.Denominator))
			}
			num, den = 4, 4
		}
		if (16*num)%den != 0 {
			if warnings != nil {
				*warnings = append(*warnings, fmt.Sprintf("小节 %d 拍号 %d/%d 非 1/16 网格整数列，已折算为 %d/16", m.Index+1, num, den, num))
			}
			den = 16
		}
		cands = append(cands, svpRawMeter{Index: m.Index, Numerator: num, Denominator: den})
	}
	sort.SliceStable(cands, func(i, j int) bool {
		return cands[i].Index < cands[j].Index
	})
	dedup := make([]svpRawMeter, 0, len(cands)+1)
	for _, m := range cands {
		if len(dedup) > 0 && dedup[len(dedup)-1].Index == m.Index {
			dedup[len(dedup)-1] = m
		} else {
			dedup = append(dedup, m)
		}
	}
	if len(dedup) == 0 || dedup[0].Index > 0 {
		dedup = append([]svpRawMeter{{Index: 0, Numerator: 4, Denominator: 4}}, dedup...)
	}

	segs := make([]svpMeterSeg, 0, len(dedup))
	curCol := 0
	curBlick := int64(0)
	for i, m := range dedup {
		if i > 0 {
			prev := segs[len(segs)-1]
			bars := m.Index - prev.barIndex
			if bars < 0 {
				bars = 0
			}
			curCol += bars * prev.barCols
			curBlick += int64(bars) * prev.barBlicks
		}
		// Skip redundant consecutive identical meters
		if len(segs) > 0 && segs[len(segs)-1].num == m.Numerator && segs[len(segs)-1].den == m.Denominator {
			continue
		}
		barCols := (16 * m.Numerator) / m.Denominator
		if barCols < 1 {
			barCols = 16
		}
		segs = append(segs, svpMeterSeg{
			barIndex:   m.Index,
			num:        m.Numerator,
			den:        m.Denominator,
			barCols:    barCols,
			barBlicks:  int64(barCols) * SVCol16Blicks,
			startCol:   curCol,
			startBlick: curBlick,
		})
	}
	return segs
}

func buildSvpTempoList(rawTempos []svpRawTempo) []SvpTempoSummary {
	type tmpEv struct {
		pos int64
		bpm float64
		seq int
	}
	var list []tmpEv
	for i, t := range rawTempos {
		if math.IsNaN(t.BPM) || math.IsInf(t.BPM, 0) || t.BPM <= 0 {
			continue
		}
		bpm := t.BPM
		if bpm < 20 {
			bpm = 20
		}
		if bpm > 400 {
			bpm = 400
		}
		pos := svpRoundInt64(t.Position)
		if pos < 0 {
			pos = 0
		}
		list = append(list, tmpEv{pos: pos, bpm: bpm, seq: i})
	}
	if len(list) == 0 {
		return []SvpTempoSummary{{Col: 0, BPM: 120}}
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].pos != list[j].pos {
			return list[i].pos < list[j].pos
		}
		return list[i].seq < list[j].seq
	})
	var out []SvpTempoSummary
	for _, ev := range list {
		col := int(math.Round(float64(ev.pos) / float64(SVCol16Blicks)))
		if col < 0 {
			col = 0
		}
		if len(out) > 0 && out[len(out)-1].Col == col {
			out[len(out)-1].BPM = ev.bpm
		} else {
			out = append(out, SvpTempoSummary{Col: col, BPM: ev.bpm})
		}
	}
	if len(out) == 0 {
		return []SvpTempoSummary{{Col: 0, BPM: 120}}
	}
	if out[0].Col > 0 {
		out = append([]SvpTempoSummary{{Col: 0, BPM: out[0].BPM}}, out...)
	}
	return out
}

// --- Key signature parsing & Krumhansl-Schmuckler estimation ---

var (
	svpStepNames = [7]byte{'C', 'D', 'E', 'F', 'G', 'A', 'B'}
	svpStepSemis = [7]int{0, 2, 4, 5, 7, 9, 11}
	svpMajorSemi = [7]int{0, 2, 4, 5, 7, 9, 11}
	svpMinorSemi = [7]int{0, 2, 3, 5, 7, 8, 10}
	ksMajorProf  = [12]float64{6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88}
	ksMinorProf  = [12]float64{6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17}
)

var svpCanonMaj = [12]struct {
	token  string
	label  string
	root   byte
	alt    int
	fifths int
}{
	{"C", "C 大调 (C Major)", 'C', 0, 0},
	{"bD", "bD 大调 (Db Major)", 'D', -1, -5},
	{"D", "D 大调 (D Major)", 'D', 0, 2},
	{"bE", "bE 大调 (Eb Major)", 'E', -1, -3},
	{"E", "E 大调 (E Major)", 'E', 0, 4},
	{"F", "F 大调 (F Major)", 'F', 0, -1},
	{"#F", "#F 大调 (F# Major)", 'F', 1, 6},
	{"G", "G 大调 (G Major)", 'G', 0, 1},
	{"bA", "bA 大调 (Ab Major)", 'A', -1, -4},
	{"A", "A 大调 (A Major)", 'A', 0, 3},
	{"bB", "bB 大调 (Bb Major)", 'B', -1, -2},
	{"B", "B 大调 (B Major)", 'B', 0, 5},
}

var svpCanonMin = [12]struct {
	token  string
	label  string
	root   byte
	alt    int
	fifths int
}{
	{"Cm", "Cm 小调 (C Minor)", 'C', 0, -3},
	{"#Cm", "#Cm 小调 (C# Minor)", 'C', 1, 4},
	{"Dm", "Dm 小调 (D Minor)", 'D', 0, -1},
	{"bEm", "bEm 小调 (Eb Minor)", 'E', -1, -6},
	{"Em", "Em 小调 (E Minor)", 'E', 0, 1},
	{"Fm", "Fm 小调 (F Minor)", 'F', 0, -4},
	{"#Fm", "#Fm 小调 (F# Minor)", 'F', 1, 3},
	{"Gm", "Gm 小调 (G Minor)", 'G', 0, -2},
	{"#Gm", "#Gm 小调 (G# Minor)", 'G', 1, 5},
	{"Am", "Am 小调 (A Minor)", 'A', 0, 0},
	{"bBm", "bBm 小调 (Bb Minor)", 'B', -1, -5},
	{"Bm", "Bm 小调 (B Minor)", 'B', 0, 2},
}

func svpStepIdx(b byte) int {
	switch b {
	case 'C', 'c':
		return 0
	case 'D', 'd':
		return 1
	case 'E', 'e':
		return 2
	case 'F', 'f':
		return 3
	case 'G', 'g':
		return 4
	case 'A', 'a':
		return 5
	case 'B', 'b':
		return 6
	default:
		return 0
	}
}

func svpKeyFromPC(pc int, isMinor bool) svpKeySpec {
	pc = ((pc % 12) + 12) % 12
	if isMinor {
		c := svpCanonMin[pc]
		return svpKeySpec{
			keyToken: c.token, label: c.label,
			rootIdx: svpStepIdx(c.root), rootStep: c.root, rootAlt: c.alt,
			isMinor: true, fifths: c.fifths,
		}
	}
	c := svpCanonMaj[pc]
	return svpKeySpec{
		keyToken: c.token, label: c.label,
		rootIdx: svpStepIdx(c.root), rootStep: c.root, rootAlt: c.alt,
		isMinor: false, fifths: c.fifths,
	}
}

func parseSvpKeyString(raw string, forceMinor *bool) (svpKeySpec, bool) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "|")
	s = strings.TrimPrefix(s, "1=")
	s = strings.TrimPrefix(s, "=")
	s = strings.TrimSuffix(s, "~")
	s = strings.ReplaceAll(s, "♯", "#")
	s = strings.ReplaceAll(s, "♭", "b")
	s = strings.TrimSpace(s)
	if s == "" {
		return svpKeyFromPC(0, false), false
	}
	isMinor := false
	if strings.HasSuffix(strings.ToLower(s), "minor") {
		isMinor = true
		s = strings.TrimSpace(s[:len(s)-5])
	} else if strings.HasSuffix(strings.ToLower(s), "major") {
		isMinor = false
		s = strings.TrimSpace(s[:len(s)-5])
	} else if strings.HasSuffix(s, "m") {
		isMinor = true
		s = s[:len(s)-1]
	} else if strings.HasSuffix(s, "M") {
		isMinor = false
		s = s[:len(s)-1]
	}
	if forceMinor != nil {
		isMinor = *forceMinor
	}

	alt := 0
	if len(s) >= 2 && (s[0] == '#' || s[0] == '+' || s[0] == 'b' || s[0] == '-') {
		if s[0] == '#' || s[0] == '+' {
			alt = 1
		} else {
			alt = -1
		}
		s = s[1:]
	}
	if len(s) == 0 {
		return svpKeyFromPC(0, false), false
	}
	root := byte(unicode.ToUpper(rune(s[0])))
	if root < 'A' || root > 'G' {
		return svpKeyFromPC(0, false), false
	}
	if len(s) >= 2 && alt == 0 {
		switch s[1] {
		case '#', '+':
			alt = 1
		case 'b', '-':
			alt = -1
		}
	}
	pc := (svpStepSemis[svpStepIdx(root)] + alt + 12) % 12
	return svpKeyFromPC(pc, isMinor), true
}

func parseSvpScale(sc *svpRawScale) (svpKeySpec, bool) {
	if sc == nil || strings.TrimSpace(sc.Root) == "" {
		return svpKeyFromPC(0, false), false
	}
	isMin := strings.Contains(strings.ToLower(sc.Type), "minor")
	return parseSvpKeyString(sc.Root, &isMin)
}

func detectKeyKrumhanslFromNotes(tracks []svpParsedTrack) SvpKeyEstimate {
	var chroma [12]float64
	total := 0.0
	for _, tr := range tracks {
		for _, n := range tr.rawNotes {
			if n.muted || n.isBreath || n.end <= n.onset {
				continue
			}
			w := float64(n.end-n.onset) / float64(SVQuarterBlicks)
			if w <= 0 {
				continue
			}
			chroma[((n.pitch%12)+12)%12] += w
			total += w
		}
	}
	if total <= 1e-6 {
		k := svpKeyFromPC(0, false)
		return SvpKeyEstimate{Key: k.keyToken, Label: k.label, Fifths: k.fifths, IsMinor: false, Confidence: 0}
	}

	meanC := 0.0
	for i := 0; i < 12; i++ {
		meanC += chroma[i]
	}
	meanC /= 12.0

	pearson := func(prof [12]float64, shift int) float64 {
		meanP := 0.0
		for i := 0; i < 12; i++ {
			meanP += prof[i]
		}
		meanP /= 12.0
		num, denC, denP := 0.0, 0.0, 0.0
		for i := 0; i < 12; i++ {
			dc := chroma[(i+shift)%12] - meanC
			dp := prof[i] - meanP
			num += dc * dp
			denC += dc * dc
			denP += dp * dp
		}
		if denC <= 1e-12 || denP <= 1e-12 {
			return -1
		}
		return num / math.Sqrt(denC*denP)
	}

	bestR, secondR := -2.0, -2.0
	bestPC := 0
	bestMinor := false
	for pc := 0; pc < 12; pc++ {
		for _, isMin := range []bool{false, true} {
			prof := ksMajorProf
			if isMin {
				prof = ksMinorProf
			}
			r := pearson(prof, pc)
			if r > bestR {
				secondR = bestR
				bestR = r
				bestPC = pc
				bestMinor = isMin
			} else if r > secondR {
				secondR = r
			}
		}
	}
	gap := bestR - secondR
	if gap < 0 {
		gap = 0
	}
	conf := ((bestR+1.0)/2.0)*0.65 + math.Min(0.35, gap*3.0)
	if conf < 0 {
		conf = 0
	}
	if conf > 0.99 {
		conf = 0.99
	}
	conf = math.Round(conf*100) / 100
	k := svpKeyFromPC(bestPC, bestMinor)
	return SvpKeyEstimate{
		Key:        k.keyToken,
		Label:      k.label,
		Fifths:     k.fifths,
		IsMinor:    k.isMinor,
		Confidence: conf,
	}
}

func resolveSvpKey(doc *svpParsedDoc, selected []svpParsedTrack, opts SvpImportOptions) (svpKeySpec, SvpKeyEstimate, *SvpKeyEstimate) {
	var declSpec *svpKeySpec
	for _, tr := range selected {
		if ks, ok := parseSvpScale(tr.declaredScale); ok {
			kcopy := ks
			declSpec = &kcopy
			break
		}
	}
	if declSpec == nil {
		for _, tr := range doc.tracks {
			if ks, ok := parseSvpScale(tr.declaredScale); ok {
				kcopy := ks
				declSpec = &kcopy
				break
			}
		}
	}
	var declEst *SvpKeyEstimate
	if declSpec != nil {
		declEst = &SvpKeyEstimate{
			Key: declSpec.keyToken, Label: declSpec.label,
			Fifths: declSpec.fifths, IsMinor: declSpec.isMinor, Confidence: 1.0,
		}
	}

	detTracks := selected
	if len(detTracks) == 0 {
		detTracks = doc.tracks
	}
	detEst := detectKeyKrumhanslFromNotes(detTracks)

	mode := strings.ToLower(strings.TrimSpace(opts.KeyMode))
	if mode == "" {
		mode = "auto"
	}
	switch mode {
	case "manual":
		if ks, ok := parseSvpKeyString(opts.ManualKey, nil); ok {
			return ks, detEst, declEst
		}
	case "svp":
		if declSpec != nil {
			return *declSpec, detEst, declEst
		}
		return svpKeyFromPC(0, false), detEst, declEst
	case "detect":
		if ks, ok := parseSvpKeyString(detEst.Key, nil); ok {
			return ks, detEst, declEst
		}
	default: // "auto"
		// Honor explicit .svp musicalScale declaration when present (guarantees lossless C-major round-trips).
		if declSpec != nil {
			return *declSpec, detEst, declEst
		}
		// When musicalScale is absent (e.g. SV1 projects), fall back to Krumhansl auto-detection.
		if detEst.Confidence >= 0.50 {
			if ks, ok := parseSvpKeyString(detEst.Key, nil); ok {
				return ks, detEst, declEst
			}
		}
	}
	return svpKeyFromPC(0, false), detEst, declEst
}

// InspectSvpBytes parses an `.svp` file into a lightweight preview summary (for UI modal).
func InspectSvpBytes(data []byte, fallbackName string) (*SvpInspectResult, error) {
	doc, err := parseSvpDocument(data, fallbackName)
	if err != nil {
		return nil, err
	}
	if len(doc.tracks) == 0 {
		return nil, fmt.Errorf("该 .svp 工程不包含任何可导入的人声/音符轨道（已跳过 %d 条伴奏音频轨）", doc.skippedAudioTracks)
	}

	anyUnmutedWithNotes := false
	for _, tr := range doc.tracks {
		if !tr.muted {
			for _, n := range tr.rawNotes {
				if !n.muted && !n.isBreath {
					anyUnmutedWithNotes = true
					break
				}
			}
		}
	}

	summaries := make([]SvpTrackSummary, 0, len(doc.tracks))
	var activeTracks []svpParsedTrack
	for _, tr := range doc.tracks {
		noteCnt, breathCnt := 0, 0
		var previewParts []string
		sortedNotes := append([]svpFlatNote(nil), tr.rawNotes...)
		sort.SliceStable(sortedNotes, func(i, j int) bool {
			if sortedNotes[i].onset != sortedNotes[j].onset {
				return sortedNotes[i].onset < sortedNotes[j].onset
			}
			return sortedNotes[i].seq < sortedNotes[j].seq
		})
		for _, n := range sortedNotes {
			if n.muted {
				continue
			}
			if n.isBreath {
				breathCnt++
				continue
			}
			noteCnt++
			if len(previewParts) < 20 && n.lyrics != "" && n.lyrics != "-" && n.lyrics != "+" {
				previewParts = append(previewParts, n.lyrics)
			}
		}
		declStr := ""
		if ks, ok := parseSvpScale(tr.declaredScale); ok {
			declStr = ks.keyToken
		}
		rec := noteCnt > 0 && (!tr.muted || !anyUnmutedWithNotes)
		if rec {
			activeTracks = append(activeTracks, tr)
		}
		summaries = append(summaries, SvpTrackSummary{
			Index:          tr.index,
			RawTrackIndex:  tr.rawIndex,
			Name:           tr.name,
			NoteCount:      noteCnt,
			RawNoteCount:   len(tr.rawNotes),
			BreathCount:    breathCnt,
			Muted:          tr.muted,
			Language:       tr.language,
			VoicebankName:  tr.voicebankName,
			LyricPreview:   joinPreviewLyrics(previewParts),
			DeclaredScale:  declStr,
			HasPhonemes:    tr.hasPhonemes,
			RecommendedUse: rec,
		})
	}

	recKeySpec, detEst, declEst := resolveSvpKey(doc, activeTracks, SvpImportOptions{KeyMode: "auto"})
	recEst := SvpKeyEstimate{
		Key: recKeySpec.keyToken, Label: recKeySpec.label,
		Fifths: recKeySpec.fifths, IsMinor: recKeySpec.isMinor,
		Confidence: detEst.Confidence,
	}
	if declEst != nil && recKeySpec.keyToken == declEst.Key {
		recEst.Confidence = declEst.Confidence
	}

	meterSums := make([]SvpMeterSummary, len(doc.meters))
	for i, m := range doc.meters {
		meterSums[i] = SvpMeterSummary{BarIndex: m.barIndex, Col: m.startCol, Numerator: m.num, Denominator: m.den}
	}

	totalCols := computeTotalCols(doc.meters, doc.maxNoteBlick)
	totalBars := countBarsUpToCol(doc.meters, totalCols)

	return &SvpInspectResult{
		FileName:           doc.fileName,
		Title:              doc.title,
		Version:            doc.version,
		TotalBars:          totalBars,
		SkippedAudioTracks: doc.skippedAudioTracks,
		Tracks:             summaries,
		Meters:             meterSums,
		Tempos:             doc.tempos,
		DeclaredKey:        declEst,
		DetectedKey:        detEst,
		RecommendedKey:     recEst,
		Warnings:           doc.warnings,
	}, nil
}

func joinPreviewLyrics(parts []string) string {
	if len(parts) == 0 {
		return ""
	}
	var sb strings.Builder
	for i, p := range parts {
		if i > 0 {
			prev := parts[i-1]
			if isASCIIWord(prev) || isASCIIWord(p) {
				sb.WriteByte(' ')
			}
		}
		sb.WriteString(p)
	}
	return sb.String()
}

func isASCIIWord(s string) bool {
	if s == "" {
		return false
	}
	r, _ := utf8.DecodeRuneInString(s)
	return r < 0x80
}

// --- §11 Progressive Octave Inverse (exact mirror of core/tympUtils.c) ---

var svpOctDegTable = [8][3]int{
	{0, 0, 0},   // 0
	{0, -8, 8},  // 1
	{2, -7, 9},  // 2
	{3, -6, 3},  // 3
	{4, -5, 4},  // 4
	{5, -4, 5},  // 5
	{-3, -3, 6}, // 6
	{-2, -9, 7}, // 7
}

func svpOctDegVal(n, prevSolm, sym int) int {
	if n == 4 && prevSolm >= 6 {
		if sym == 1 {
			return -5
		}
		if sym == 2 {
			return 4
		}
		return -5
	}
	if n == 5 && !(prevSolm >= 2 && prevSolm <= 4) {
		if sym == 1 {
			return -4
		}
		if sym == 2 {
			return 5
		}
		return -4
	}
	return svpOctDegTable[n][sym]
}

type svpMappedPitch struct {
	degree int  // 1..7
	acc    byte // '+', '-', or 0
	step   byte
	alter  int
	octave int
}

func svpMidiToPitchInKey(midi int, ks svpKeySpec, preferFlat bool) svpMappedPitch {
	if midi < 12 {
		midi = 12
	}
	if midi > 119 {
		midi = 119
	}
	tonicPC := (svpStepSemis[ks.rootIdx] + ks.rootAlt + 12) % 12
	pc := ((midi - tonicPC) % 12 + 12) % 12

	var deg int
	var acc byte
	if ks.isMinor {
		// Natural minor degrees: 0:1, 2:2, 3:3, 5:4, 7:5, 8:6, 10:7
		switch pc {
		case 0:
			deg, acc = 1, 0
		case 1:
			if preferFlat {
				deg, acc = 2, '-'
			} else {
				deg, acc = 1, '+'
			}
		case 2:
			deg, acc = 2, 0
		case 3:
			deg, acc = 3, 0
		case 4:
			deg, acc = 3, '+'
		case 5:
			deg, acc = 4, 0
		case 6:
			if preferFlat {
				deg, acc = 5, '-'
			} else {
				deg, acc = 4, '+'
			}
		case 7:
			deg, acc = 5, 0
		case 8:
			deg, acc = 6, 0
		case 9:
			deg, acc = 6, '+'
		case 10:
			deg, acc = 7, 0
		case 11:
			deg, acc = 7, '+'
		}
	} else {
		switch pc {
		case 0:
			deg, acc = 1, 0
		case 1:
			if preferFlat {
				deg, acc = 2, '-'
			} else {
				deg, acc = 1, '+'
			}
		case 2:
			deg, acc = 2, 0
		case 3:
			if preferFlat {
				deg, acc = 3, '-'
			} else {
				deg, acc = 2, '+'
			}
		case 4:
			deg, acc = 3, 0
		case 5:
			deg, acc = 4, 0
		case 6:
			if preferFlat {
				deg, acc = 5, '-'
			} else {
				deg, acc = 4, '+'
			}
		case 7:
			deg, acc = 5, 0
		case 8:
			if preferFlat {
				deg, acc = 6, '-'
			} else {
				deg, acc = 5, '+'
			}
		case 9:
			deg, acc = 6, 0
		case 10:
			if preferFlat {
				deg, acc = 7, '-'
			} else {
				deg, acc = 6, '+'
			}
		case 11:
			deg, acc = 7, 0
		}
	}

	stepIdx := (ks.rootIdx + deg - 1) % 7
	step := svpStepNames[stepIdx]
	scaleSemi := svpMajorSemi[deg-1]
	if ks.isMinor {
		scaleSemi = svpMinorSemi[deg-1]
	}
	accVal := 0
	if acc == '+' {
		accVal = 1
	} else if acc == '-' {
		accVal = -1
	}
	target := svpStepSemis[ks.rootIdx] + scaleSemi + ks.rootAlt + accVal
	alter := target - svpStepSemis[stepIdx]
	for alter > 6 {
		alter -= 12
	}
	for alter < -6 {
		alter += 12
	}
	oct := int(math.Round(float64(midi-svpStepSemis[stepIdx]-alter)/12.0)) - 1
	if oct < 0 {
		oct = 0
	}
	if oct > 9 {
		oct = 9
	}
	return svpMappedPitch{degree: deg, acc: acc, step: step, alter: alter, octave: oct}
}

type svpOctAnchor struct {
	valid  bool
	step   byte
	octave int
}

func svpSolveOctaveSyms(deg, targetOct int, ks svpKeySpec, anchor svpOctAnchor) []byte {
	if !anchor.valid {
		return nil // First note uses head `>N` directly (C99 ignores sym on first note)
	}
	prevIdx := svpStepIdx(anchor.step)
	prevSolm := ((prevIdx - ks.rootIdx + 7) % 7) + 1
	prevSci := 7*anchor.octave + prevIdx
	d := ((deg-1)%7+7)%7 + 1
	n := ((d - prevSolm + 7) % 7) + 1

	baseOct := func(sym int) int {
		val := svpOctDegVal(n, prevSolm, sym)
		steps := 0
		if val > 0 {
			steps = val - 1
		} else if val < 0 {
			steps = val + 1
		}
		pos := prevSci + steps
		if pos >= 0 {
			return pos / 7
		}
		return -((-pos + 6) / 7)
	}

	oct0 := baseOct(0)
	if targetOct == oct0 {
		return nil
	}
	oct2 := baseOct(2) // single '\''
	oct1 := baseOct(1) // single '.'

	var best []byte
	if targetOct >= oct2 {
		cnt := 1 + (targetOct - oct2)
		if cnt > 4 {
			cnt = 4
		}
		best = bytes.Repeat([]byte{'\''}, cnt)
	}
	if targetOct <= oct1 {
		cnt := 1 + (oct1 - targetOct)
		if cnt > 4 {
			cnt = 4
		}
		cand := bytes.Repeat([]byte{'.'}, cnt)
		if len(best) == 0 || len(cand) < len(best) {
			best = cand
		}
	}
	if len(best) == 0 {
		diff := targetOct - oct0
		if diff > 0 {
			if diff > 4 {
				diff = 4
			}
			return bytes.Repeat([]byte{'\''}, diff)
		}
		if diff < 0 {
			cnt := -diff
			if cnt > 4 {
				cnt = 4
			}
			return bytes.Repeat([]byte{'.'}, cnt)
		}
	}
	return best
}

// --- Meter / Measure helpers ---

func meterSegAtCol(segs []svpMeterSeg, col int) int {
	idx := 0
	for i := 1; i < len(segs); i++ {
		if segs[i].startCol <= col {
			idx = i
		} else {
			break
		}
	}
	return idx
}

func twoMeasureColsAtCol(segs []svpMeterSeg, col int) int {
	si := meterSegAtCol(segs, col)
	bc := segs[si].barCols
	if bc <= 0 {
		bc = 16
	}
	// Exact two-measure limit matching core/tymp2musicXML.c (2 * current barCols; if meter changes inside, use next barCols for 2nd bar)
	nextBarCol := segs[si].startCol + (((col-segs[si].startCol)/bc)+1)*bc
	si2 := meterSegAtCol(segs, nextBarCol)
	bc2 := segs[si2].barCols
	if bc2 <= 0 {
		bc2 = bc
	}
	return bc + bc2
}

func computeTotalCols(segs []svpMeterSeg, maxBlick int64) int {
	lastCol := int(math.Ceil(float64(maxBlick) / float64(SVCol16Blicks)))
	if lastCol < 16 {
		lastCol = 16
	}
	si := meterSegAtCol(segs, lastCol)
	seg := segs[si]
	rel := lastCol - seg.startCol
	if rel < seg.barCols {
		rel = seg.barCols
	}
	bars := (rel + seg.barCols - 1) / seg.barCols
	return seg.startCol + bars*seg.barCols
}

func countBarsUpToCol(segs []svpMeterSeg, totalCols int) int {
	bars := 0
	for i, s := range segs {
		endCol := totalCols
		if i+1 < len(segs) && segs[i+1].startCol < endCol {
			endCol = segs[i+1].startCol
		}
		if endCol > s.startCol {
			bars += (endCol - s.startCol + s.barCols - 1) / s.barCols
		}
	}
	if bars < 1 {
		bars = 1
	}
	return bars
}

// --- Track quantization, triplet detection, and .tymp encoding ---

type svpTripletBlock struct {
	startCol  int
	spanCols  int // 4 for %, 8 for %%
	isDouble  bool
	slots     [3]*svpFlatNote // nil if rest or hold
	slotHolds [3]bool         // true if '_' hold
	endBlick  int64
}

type svpQuantEvent struct {
	col         int
	endCol      int
	midi        int
	lyric       string
	phonemes    string
	isAutoSplit bool
	gapBefore   int // columns of rest before this event
}

type svpEncodedTrack struct {
	name           string
	octaveBase     int
	aboveRows      []string
	musicRow       string
	belowRow       string
	lyricRow       string
	noteCount      int
	tripletCount   int
	autoSplitCount int
	skippedBreath  int
	skippedMuted   int
	droppedOverlap int
}

func cleanSvpNotesForTrack(raw []svpFlatNote, skipBreath bool) (cleaned []svpFlatNote, skippedBreath, skippedMuted, droppedOverlap int) {
	cands := make([]svpFlatNote, 0, len(raw))
	for _, n := range raw {
		if n.muted {
			skippedMuted++
			continue
		}
		if skipBreath && n.isBreath {
			skippedBreath++
			continue
		}
		cands = append(cands, n)
	}
	sort.SliceStable(cands, func(i, j int) bool {
		if cands[i].onset != cands[j].onset {
			return cands[i].onset < cands[j].onset
		}
		if cands[i].pitch != cands[j].pitch {
			return cands[i].pitch > cands[j].pitch
		}
		return cands[i].seq < cands[j].seq
	})

	const sameOnsetTol = SVCol16Blicks / 8
	for _, n := range cands {
		if len(cleaned) > 0 {
			prev := &cleaned[len(cleaned)-1]
			if n.onset-prev.onset < sameOnsetTol {
				// Same instant chord/overlap: keep higher pitch (already sorted pitch desc)
				droppedOverlap++
				if n.pitch == prev.pitch && n.end > prev.end {
					prev.end = n.end
				}
				continue
			}
			if prev.end > n.onset {
				prev.end = n.onset
			}
		}
		cleaned = append(cleaned, n)
	}
	return cleaned, skippedBreath, skippedMuted, droppedOverlap
}

func detectTripletsForTrack(notes []svpFlatNote, segs []svpMeterSeg, totalCols int) (map[int]*svpTripletBlock, []bool) {
	blocks := make(map[int]*svpTripletBlock)
	consumed := make([]bool, len(notes))
	if len(notes) == 0 {
		return blocks, consumed
	}

	tol := float64(SVCol16Blicks) * 0.16
	tryWindow := func(winCol, spanCols int, isDouble bool) bool {
		winBlick := int64(winCol) * SVCol16Blicks
		winDur := int64(spanCols) * SVCol16Blicks
		winEnd := winBlick + winDur

		var idxs []int
		for i, n := range notes {
			if consumed[i] {
				continue
			}
			if float64(n.onset) >= float64(winBlick)-tol && float64(n.onset) < float64(winEnd)-tol {
				idxs = append(idxs, i)
			}
		}
		if len(idxs) == 0 || len(idxs) > 3 {
			return false
		}

		slotDur := float64(winDur) / 3.0
		var slotNotes [3]*svpFlatNote
		var slotIdxs [3]int
		offGrid := false

		for _, idx := range idxs {
			rel := float64(notes[idx].onset - winBlick)
			relCol := rel / float64(SVCol16Blicks)
			nearestCol := math.Round(relCol)
			if math.Abs(relCol-nearestCol) > 0.18 {
				offGrid = true
			}
			sf := rel / slotDur
			si := int(math.Round(sf))
			if si < 0 || si > 2 {
				return false
			}
			if math.Abs(rel-float64(si)*slotDur) > tol {
				return false
			}
			if slotNotes[si] != nil {
				return false // two notes in same triplet slot
			}
			ncopy := notes[idx]
			slotNotes[si] = &ncopy
			slotIdxs[si] = idx + 1
		}
		if !offGrid {
			return false
		}
		// For 2-beat triplets (%%), require at least one note in the 2nd beat (slot 2)
		// so a 1-beat triplet inside beat 0 is never greedily swallowed as a 2-beat triplet.
		if isDouble && slotNotes[2] == nil {
			return false
		}

		// Determine if any earlier note sustains into slot 0 (or between slots)
		var prevEnd int64
		for i := range notes {
			if notes[i].onset < winBlick-int64(tol) && notes[i].end > prevEnd {
				prevEnd = notes[i].end
			}
		}
		var holds [3]bool
		activeEnd := prevEnd
		for k := 0; k < 3; k++ {
			if slotNotes[k] != nil {
				activeEnd = slotNotes[k].end
			} else {
				slotMid := float64(winBlick) + (float64(k)+0.5)*slotDur
				if float64(activeEnd) > slotMid {
					holds[k] = true
				}
			}
		}

		for k := 0; k < 3; k++ {
			if slotIdxs[k] > 0 {
				consumed[slotIdxs[k]-1] = true
			}
		}
		blocks[winCol] = &svpTripletBlock{
			startCol:  winCol,
			spanCols:  spanCols,
			isDouble:  isDouble,
			slots:     slotNotes,
			slotHolds: holds,
			endBlick:  activeEnd,
		}
		return true
	}

	// Walk every bar in every meter segment so tuplets never straddle barlines or meter changes.
	for si, seg := range segs {
		segEnd := totalCols
		if si+1 < len(segs) && segs[si+1].startCol < segEnd {
			segEnd = segs[si+1].startCol
		}
		for barStart := seg.startCol; barStart < segEnd; barStart += seg.barCols {
			barEnd := barStart + seg.barCols
			if barEnd > segEnd {
				barEnd = segEnd
			}
			for col := barStart; col < barEnd; {
				if col+8 <= barEnd && tryWindow(col, 8, true) {
					col += 8
					continue
				}
				if col+4 <= barEnd && tryWindow(col, 4, false) {
					col += 4
					continue
				}
				col += 4
			}
		}
	}
	return blocks, consumed
}

func encodeSvpTrack(tr svpParsedTrack, segs []svpMeterSeg, totalCols int, ks svpKeySpec, preferFlat bool, opts SvpImportOptions) svpEncodedTrack {
	gridStep := 1
	if opts.Grid == 8 {
		gridStep = 2
	}
	detectTrip := svpBoolOpt(opts.DetectTriplets, true) && gridStep == 1
	skipBreath := svpBoolOpt(opts.SkipBreathNotes, true)
	preservePh := svpBoolOpt(opts.PreservePhonemes, true)
	snapGaps := svpBoolOpt(opts.SnapMicroGaps, true)

	notes, skippedBreath, skippedMuted, droppedOverlap := cleanSvpNotesForTrack(tr.rawNotes, skipBreath)
	res := svpEncodedTrack{
		name:           tr.name,
		octaveBase:     4,
		skippedBreath:  skippedBreath,
		skippedMuted:   skippedMuted,
		droppedOverlap: droppedOverlap,
	}
	if len(notes) == 0 {
		res.aboveRows = []string{""}
		return res
	}

	var tripBlocks map[int]*svpTripletBlock
	var consumed []bool
	if detectTrip {
		tripBlocks, consumed = detectTripletsForTrack(notes, segs, totalCols)
	} else {
		tripBlocks = make(map[int]*svpTripletBlock)
		consumed = make([]bool, len(notes))
	}

	// Mark columns owned by triplet blocks
	inTriplet := make([]bool, totalCols+16)
	for _, tb := range tripBlocks {
		for c := tb.startCol; c < tb.startCol+tb.spanCols && c < len(inTriplet); c++ {
			inTriplet[c] = true
		}
	}

	// Quantize non-triplet notes
	var qEvents []svpQuantEvent
	gridBlick := int64(gridStep) * SVCol16Blicks
	for i, n := range notes {
		if consumed[i] {
			continue
		}
		col := int(math.Round(float64(n.onset)/float64(gridBlick))) * gridStep
		if col < 0 {
			col = 0
		}
		if col >= totalCols {
			continue
		}
		// Avoid colliding into an already-claimed triplet window
		if col < len(inTriplet) && inTriplet[col] {
			for col < totalCols && col < len(inTriplet) && inTriplet[col] {
				col += gridStep
			}
			if col >= totalCols {
				continue
			}
		}
		endCol := int(math.Round(float64(n.end)/float64(gridBlick))) * gridStep
		if endCol <= col {
			endCol = col + gridStep
		}
		if endCol > totalCols {
			endCol = totalCols
		}

		if len(qEvents) > 0 {
			prev := &qEvents[len(qEvents)-1]
			if col == prev.col {
				// Nudge rapid ornament to col + gridStep if free & outside triplet
				nudged := col + gridStep
				if nudged < totalCols && (nudged >= len(inTriplet) || !inTriplet[nudged]) {
					prev.endCol = nudged
					col = nudged
					if endCol <= col {
						endCol = col + gridStep
					}
					if endCol > totalCols {
						endCol = totalCols
					}
				} else {
					res.droppedOverlap++
					if n.pitch > prev.midi {
						prev.midi = n.pitch
						prev.lyric = n.lyrics
						prev.phonemes = n.phonemes
					}
					continue
				}
			} else {
				if prev.endCol > col {
					prev.endCol = col
				} else if snapGaps && prev.endCol < col {
					// Check original blick gap against half a grid step
					prevNoteIdx := i - 1
					for prevNoteIdx >= 0 && consumed[prevNoteIdx] {
						prevNoteIdx--
					}
					if prevNoteIdx >= 0 {
						rawGap := n.onset - notes[prevNoteIdx].end
						if rawGap >= 0 && rawGap < gridBlick/2 {
							prev.endCol = col
						}
					}
				}
			}
		}
		qEvents = append(qEvents, svpQuantEvent{
			col:      col,
			endCol:   endCol,
			midi:     n.pitch,
			lyric:    n.lyrics,
			phonemes: n.phonemes,
		})
	}

	// Clamp quantized notes so they don't run past the start of any triplet block
	for i := range qEvents {
		ev := &qEvents[i]
		for c := ev.col + 1; c < ev.endCol && c < len(inTriplet); c++ {
			if inTriplet[c] {
				ev.endCol = c
				break
			}
		}
	}

	// Split any single note exceeding .tymp's 2-full-measure sustain cap into continuation tied notes
	var expanded []svpQuantEvent
	for _, ev := range qEvents {
		cur := ev
		for {
			limit := twoMeasureColsAtCol(segs, cur.col)
			if cur.endCol-cur.col <= limit {
				expanded = append(expanded, cur)
				break
			}
			splitCol := cur.col + limit
			if splitCol >= totalCols || (splitCol < len(inTriplet) && inTriplet[splitCol]) {
				expanded = append(expanded, cur)
				break
			}
			head := cur
			head.endCol = splitCol
			expanded = append(expanded, head)
			res.autoSplitCount++
			cur = svpQuantEvent{
				col:         splitCol,
				endCol:      cur.endCol,
				midi:        cur.midi,
				lyric:       "-",
				phonemes:    "",
				isAutoSplit: true,
			}
		}
	}
	qEvents = expanded

	// Build unified timeline of normal events + triplet blocks in strict column order
	type timelineItem struct {
		col     int
		endCol  int
		normal  *svpQuantEvent
		triplet *svpTripletBlock
	}
	var items []timelineItem
	for i := range qEvents {
		ev := &qEvents[i]
		items = append(items, timelineItem{col: ev.col, endCol: ev.endCol, normal: ev})
	}
	for _, tb := range tripBlocks {
		endCol := int(math.Round(float64(tb.endBlick) / float64(SVCol16Blicks)))
		if endCol < tb.startCol+tb.spanCols {
			endCol = tb.startCol + tb.spanCols
		}
		if endCol > totalCols {
			endCol = totalCols
		}
		items = append(items, timelineItem{col: tb.startCol, endCol: endCol, triplet: tb})
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].col < items[j].col
	})

	music := bytes.Repeat([]byte{' '}, totalCols)
	aboveCol := make([][]byte, totalCols)
	belowCol := make([]byte, totalCols)
	for i := range belowCol {
		belowCol[i] = ' '
	}

	type lyricEntry struct {
		lyric     string
		phonemes  string
		gapBefore int
	}
	var lyricEntries []lyricEntry
	hasAnyRealLyric := false
	for _, it := range items {
		if it.normal != nil {
			if it.normal.lyric != "" && !it.normal.isAutoSplit {
				hasAnyRealLyric = true
			}
		} else if it.triplet != nil {
			for k := 0; k < 3; k++ {
				if it.triplet.slots[k] != nil && it.triplet.slots[k].lyrics != "" {
					hasAnyRealLyric = true
				}
			}
		}
	}

	var anchor svpOctAnchor
	lastEndCol := 0
	placedFirst := false

	placeNote := func(col, midi int, lyr, ph string, gapBefore int) {
		mp := svpMidiToPitchInKey(midi, ks, preferFlat)
		if !placedFirst {
			res.octaveBase = mp.octave
			placedFirst = true
		}
		octSyms := svpSolveOctaveSyms(mp.degree, mp.octave, ks, anchor)
		music[col] = byte('0' + mp.degree)
		if len(octSyms) > 0 {
			aboveCol[col] = append([]byte(nil), octSyms...)
		}
		if mp.acc != 0 {
			belowCol[col] = mp.acc
		}
		anchor = svpOctAnchor{valid: true, step: mp.step, octave: mp.octave}
		res.noteCount++
		lyricEntries = append(lyricEntries, lyricEntry{lyric: lyr, phonemes: ph, gapBefore: gapBefore})
	}

	for idx, it := range items {
		gap := 0
		if idx == 0 {
			if it.col > 0 {
				music[0] = '0'
				gap = it.col
			}
		} else if it.col > lastEndCol {
			gap = it.col - lastEndCol
			if lastEndCol < totalCols && music[lastEndCol] == ' ' {
				music[lastEndCol] = '0'
			}
		}

		if it.normal != nil {
			placeNote(it.normal.col, it.normal.midi, it.normal.lyric, it.normal.phonemes, gap)
			lastEndCol = it.endCol
		} else if it.triplet != nil {
			tb := it.triplet
			res.tripletCount++
			baseOff := 1
			music[tb.startCol] = '%'
			if tb.isDouble {
				music[tb.startCol+1] = '%'
				baseOff = 2
			}
			for k := 0; k < 3; k++ {
				sc := tb.startCol + baseOff + k
				if sc >= totalCols {
					break
				}
				if tb.slots[k] != nil {
					slotGap := 0
					if k == 0 {
						slotGap = gap
					} else if tb.slots[k-1] == nil && !tb.slotHolds[k-1] {
						slotGap = 2
					}
					placeNote(sc, tb.slots[k].pitch, tb.slots[k].lyrics, tb.slots[k].phonemes, slotGap)
				} else if tb.slotHolds[k] && placedFirst {
					music[sc] = '_'
				} else {
					music[sc] = '0'
				}
			}
			// Clamp triplet tail to next event start
			nextCol := totalCols
			if idx+1 < len(items) {
				nextCol = items[idx+1].col
			}
			endC := it.endCol
			if endC > nextCol {
				endC = nextCol
			}
			// Also respect 2-measure sustain cap after triplet last note
			limit := twoMeasureColsAtCol(segs, tb.startCol)
			if endC-tb.startCol > limit {
				endC = tb.startCol + limit
			}
			lastEndCol = endC
		}
	}

	// Trailing rest if final note stops before the end of the last bar
	if placedFirst && lastEndCol < totalCols && music[lastEndCol] == ' ' {
		music[lastEndCol] = '0'
	}

	// Materialize above-aux rows (at least 1 row; stacked top-to-bottom when ''/.. present)
	maxDepth := 1
	for c := 0; c < totalCols; c++ {
		if len(aboveCol[c]) > maxDepth {
			maxDepth = len(aboveCol[c])
		}
	}
	aboveRows := make([]string, 0, maxDepth)
	for lvl := maxDepth - 1; lvl >= 0; lvl-- {
		row := bytes.Repeat([]byte{' '}, totalCols)
		for c := 0; c < totalCols; c++ {
			if lvl < len(aboveCol[c]) {
				row[c] = aboveCol[c][lvl]
			}
		}
		aboveRows = append(aboveRows, strings.TrimRight(string(row), " "))
	}

	res.aboveRows = aboveRows
	res.musicRow = strings.TrimRight(string(music), " ")
	res.belowRow = strings.TrimRight(string(belowCol), " ")
	if hasAnyRealLyric {
		tokens := make([]string, 0, len(lyricEntries))
		gaps := make([]int, 0, len(lyricEntries))
		for _, le := range lyricEntries {
			tok := formatSvpLyricToken(le.lyric, le.phonemes, preservePh)
			tokens = append(tokens, tok)
			gaps = append(gaps, le.gapBefore)
		}
		res.lyricRow = serializeTympLyricLine(tokens, gaps)
	}
	return res
}

func sanitizeSvpPhonemes(ph string) string {
	ph = strings.TrimSpace(ph)
	if ph == "" {
		return ""
	}
	var sb strings.Builder
	for _, r := range ph {
		if r == '[' || r == ']' || r == '"' || r == '\r' || r == '\n' || r == '\t' {
			continue
		}
		sb.WriteRune(r)
	}
	s := strings.Join(strings.Fields(sb.String()), " ")
	if len(s) > 58 {
		// Trim cleanly on UTF-8 rune boundary
		for len(s) > 58 {
			_, sz := utf8.DecodeLastRuneInString(s)
			s = s[:len(s)-sz]
		}
		s = strings.TrimSpace(s)
	}
	return s
}

func formatSvpLyricToken(rawLyric, rawPhonemes string, preservePhonemes bool) string {
	s := strings.TrimSpace(rawLyric)
	s = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '\t' || r == '[' || r == ']' {
			return -1
		}
		return r
	}, s)
	s = strings.TrimSpace(s)
	if s == "" || s == "-" || s == "+" || s == "－" {
		return "-"
	}
	// Replace inner spaces in multi-word single-note lyric with underscore/hyphen so it remains 1 token
	if strings.ContainsRune(s, ' ') {
		s = strings.ReplaceAll(strings.Join(strings.Fields(s), ""), " ", "")
		if s == "" {
			return "-"
		}
	}
	if preservePhonemes {
		ph := sanitizeSvpPhonemes(rawPhonemes)
		if ph != "" {
			return fmt.Sprintf("%s[p:%s]", s, ph)
		}
	}
	return s
}

func serializeTympLyricLine(tokens []string, gaps []int) string {
	if len(tokens) == 0 {
		return ""
	}
	var sb strings.Builder
	hasNonASCII := false
	hasMultiLetterASCII := false
	allDashes := true

	for i, tok := range tokens {
		if tok != "-" {
			allDashes = false
		}
		baseTok := tok
		if bi := strings.IndexByte(tok, '['); bi > 0 {
			baseTok = tok[:bi]
		}
		alphaCnt := 0
		for _, r := range baseTok {
			if r >= 0x80 {
				hasNonASCII = true
			} else if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') {
				alphaCnt++
			}
		}
		if alphaCnt >= 2 {
			hasMultiLetterASCII = true
		}

		if i > 0 {
			prev := tokens[i-1]
			needSpace := gaps[i] >= 2 || tok == "-" || prev == "-" || isASCIIWord(tok) || isASCIIWord(prev)
			if needSpace {
				sb.WriteByte(' ')
			}
		}
		sb.WriteString(tok)
	}
	joined := sb.String()
	first := tokens[0]
	needsWrap := false
	if len(first) > 0 && first[0] >= '0' && first[0] <= '9' {
		needsWrap = true
	}
	if strings.ContainsAny(joined, `|<>&"`) {
		needsWrap = true
	}
	if !hasNonASCII && !hasMultiLetterASCII && !allDashes {
		needsWrap = true
	}
	if !hasNonASCII && looksLikeChordLineSimple(tokens) {
		needsWrap = true
	}
	if needsWrap {
		safe := strings.ReplaceAll(joined, `"`, `'`)
		return fmt.Sprintf(`*l|"%s"`, safe)
	}
	return joined
}

func looksLikeChordLineSimple(tokens []string) bool {
	if len(tokens) == 0 {
		return false
	}
	for _, t := range tokens {
		if t == "-" {
			continue
		}
		if len(t) == 0 || t[0] < 'A' || t[0] > 'G' {
			return false
		}
	}
	return true
}

func formatSvpBPM(bpm float64) string {
	rounded := math.Round(bpm)
	if math.Abs(bpm-rounded) < 0.005 {
		return strconv.Itoa(int(rounded))
	}
	s := strconv.FormatFloat(bpm, 'f', 2, 64)
	s = strings.TrimRight(s, "0")
	s = strings.TrimRight(s, ".")
	return s
}

func buildSvpRuler(segs []svpMeterSeg, totalCols int) string {
	zone := bytes.Repeat([]byte{' '}, totalCols+1)
	for si, seg := range segs {
		endCol := totalCols
		if si+1 < len(segs) && segs[si+1].startCol < endCol {
			endCol = segs[si+1].startCol
		}
		beatCols := 4
		if seg.den > 0 && 16%seg.den == 0 {
			beatCols = 16 / seg.den
		}
		if beatCols < 1 {
			beatCols = 1
		}
		for c := seg.startCol; c < endCol; c++ {
			rel := c - seg.startCol
			if rel%seg.barCols == 0 {
				zone[c] = '|'
			} else if rel%beatCols == 0 {
				zone[c] = '.'
			}
		}
	}
	return strings.TrimRight(string(zone), " ")
}

func buildSvpHeaderDirectives(segs []svpMeterSeg, tempos []SvpTempoSummary, totalCols int) (string, int) {
	byCol := make(map[int][]string)
	for i := 1; i < len(segs); i++ {
		if segs[i].startCol > 0 && segs[i].startCol < totalCols {
			byCol[segs[i].startCol] = append(byCol[segs[i].startCol], fmt.Sprintf("|%d/%d", segs[i].num, segs[i].den))
		}
	}
	thinned := 0
	lastBPM := 120.0
	if len(tempos) > 0 {
		lastBPM = tempos[0].BPM
	}
	for i := 1; i < len(tempos); i++ {
		t := tempos[i]
		if t.Col <= 0 || t.Col >= totalCols {
			continue
		}
		if math.Abs(t.BPM-lastBPM) < 0.5 {
			thinned++
			continue
		}
		byCol[t.Col] = append(byCol[t.Col], fmt.Sprintf("|vb%s", formatSvpBPM(t.BPM)))
		lastBPM = t.BPM
	}
	if len(byCol) == 0 {
		return "", thinned
	}
	cols := make([]int, 0, len(byCol))
	for c := range byCol {
		cols = append(cols, c)
	}
	sort.Ints(cols)

	maxLen := totalCols + 32
	for _, c := range cols {
		tok := strings.Join(byCol[c], "")
		if c+len(tok)+1 > maxLen {
			maxLen = c + len(tok) + 1
		}
	}
	zone := bytes.Repeat([]byte{' '}, maxLen)
	occupiedUntil := -1
	for _, c := range cols {
		tok := strings.Join(byCol[c], "")
		if c <= occupiedUntil {
			// Meter change must win if present; otherwise skip colliding micro-tempo point
			hasMeter := strings.Contains(tok, "/")
			if !hasMeter {
				thinned++
				continue
			}
			// Keep meter only at shifted safe spot? No, skip colliding tempo before it instead;
			// since cols are sorted ascending, meter at c collides with an earlier long token — place right after space
			c = occupiedUntil + 1
			if c+len(tok) >= len(zone) {
				zone = append(zone, bytes.Repeat([]byte{' '}, c+len(tok)-len(zone)+8)...)
			}
		}
		copy(zone[c:], tok)
		occupiedUntil = c + len(tok)
	}
	return strings.TrimRight(string(zone), " "), thinned
}

func sanitizeTrackComment(name string) string {
	s := strings.ReplaceAll(strings.TrimSpace(name), "*/", "")
	s = strings.ReplaceAll(s, "/*", "")
	s = strings.ReplaceAll(s, "||", "")
	s = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '\t' {
			return ' '
		}
		return r
	}, s)
	runes := []rune(strings.TrimSpace(s))
	if len(runes) > 16 {
		runes = runes[:16]
	}
	return string(runes)
}

func svpDisplayWidth(s string) int {
	w := 0
	for _, r := range s {
		if r >= 0x1100 && ((r <= 0x115F) || r == 0x2329 || r == 0x232A ||
			(r >= 0x2E80 && r <= 0xA4CF && r != 0x303F) ||
			(r >= 0xAC00 && r <= 0xD7A3) ||
			(r >= 0xF900 && r <= 0xFAFF) ||
			(r >= 0xFE10 && r <= 0xFE19) ||
			(r >= 0xFE30 && r <= 0xFE6F) ||
			(r >= 0xFF00 && r <= 0xFF60) ||
			(r >= 0xFFE0 && r <= 0xFFE6)) {
			w += 2
		} else {
			w++
		}
	}
	return w
}

func padSvpHead(head, music string) string {
	dw := svpDisplayWidth(head)
	if dw < svpHeadWidth {
		head += strings.Repeat(" ", svpHeadWidth-dw)
	}
	return head + "||" + strings.TrimRight(music, " ")
}

// ConvertSvpBytes converts raw `.svp` bytes into a spec-compliant `.tymp` score.
func ConvertSvpBytes(data []byte, fallbackName string, opts SvpImportOptions) (*SvpConvertResult, error) {
	doc, err := parseSvpDocument(data, fallbackName)
	if err != nil {
		return nil, err
	}
	if len(doc.tracks) == 0 {
		return nil, fmt.Errorf("该 .svp 工程不包含任何可导入的人声/音符轨道（已跳过 %d 条伴奏音频轨）", doc.skippedAudioTracks)
	}

	// Select target tracks
	var selected []svpParsedTrack
	if len(opts.TrackIndices) > 0 {
		seen := make(map[int]bool)
		for _, idx := range opts.TrackIndices {
			if idx >= 0 && idx < len(doc.tracks) && !seen[idx] {
				seen[idx] = true
				selected = append(selected, doc.tracks[idx])
			}
		}
	} else {
		for _, tr := range doc.tracks {
			if len(tr.rawNotes) == 0 {
				continue
			}
			if tr.muted && !opts.IncludeMutedTracks {
				continue
			}
			selected = append(selected, tr)
		}
		// Fallback: if all tracks with notes were muted, include them rather than failing
		if len(selected) == 0 {
			for _, tr := range doc.tracks {
				if len(tr.rawNotes) > 0 {
					selected = append(selected, tr)
				}
			}
		}
	}
	if len(selected) == 0 {
		return nil, fmt.Errorf("所选 .svp 轨道中没有任何可转换的音符")
	}

	ks, _, _ := resolveSvpKey(doc, selected, opts)
	preferFlat := ks.fifths < 0 || ks.isMinor
	if opts.PreferFlat != nil {
		preferFlat = *opts.PreferFlat
	}

	maxBlick := int64(0)
	for _, tr := range selected {
		for _, n := range tr.rawNotes {
			if n.end > maxBlick {
				maxBlick = n.end
			}
		}
	}
	totalCols := computeTotalCols(doc.meters, maxBlick)

	encoded := make([]svpEncodedTrack, 0, len(selected))
	totalNotes, totalTriplets, totalSplits := 0, 0, 0
	totalSkippedBreath, totalSkippedMuted, totalDroppedOverlap := 0, 0, 0
	for _, tr := range selected {
		enc := encodeSvpTrack(tr, doc.meters, totalCols, ks, preferFlat, opts)
		totalSkippedBreath += enc.skippedBreath
		totalSkippedMuted += enc.skippedMuted
		totalDroppedOverlap += enc.droppedOverlap
		if enc.noteCount == 0 {
			continue
		}
		totalNotes += enc.noteCount
		totalTriplets += enc.tripletCount
		totalSplits += enc.autoSplitCount
		encoded = append(encoded, enc)
	}
	if len(encoded) == 0 {
		return nil, fmt.Errorf("过滤静音与呼吸音符后，所选 .svp 轨道中没有剩余有效音符")
	}

	title := strings.TrimSpace(opts.Title)
	if title == "" {
		title = doc.title
	}
	initMeter := doc.meters[0]
	initBPM := 120.0
	if len(doc.tempos) > 0 {
		initBPM = doc.tempos[0].BPM
	}
	ruler := buildSvpRuler(doc.meters, totalCols)
	headerMusic, thinnedTempos := buildSvpHeaderDirectives(doc.meters, doc.tempos, totalCols)
	groupHead := fmt.Sprintf("{ |%d/%d |=%s |vb%s }", initMeter.num, initMeter.den, ks.keyToken, formatSvpBPM(initBPM))

	var lines []string
	lines = append(lines, fmt.Sprintf("%s by Synthesizer V", title))
	lines = append(lines, "instruments: PNO")
	lines = append(lines, padSvpHead("#timestamp:", ruler))
	lines = append(lines, padSvpHead(groupHead, headerMusic))
	lines = append(lines, padSvpHead("chords,eg.C,Am,Bmin7:", ""))

	for i, enc := range encoded {
		for _, ar := range enc.aboveRows {
			lines = append(lines, padSvpHead("", ar))
		}
		var meta string
		if i == 0 {
			meta = fmt.Sprintf("/*LV.pitch range of 1st note:*/ >%d", enc.octaveBase)
		} else {
			cname := sanitizeTrackComment(enc.name)
			if cname != "" {
				meta = fmt.Sprintf("[/*Harmony: %s*/ >%d", cname, enc.octaveBase)
			} else {
				meta = fmt.Sprintf("[/*Harmony*/ >%d", enc.octaveBase)
			}
		}
		lines = append(lines, padSvpHead(meta, enc.musicRow))
		lines = append(lines, padSvpHead("", enc.belowRow))
		lines = append(lines, padSvpHead("/*lyrics*/", enc.lyricRow))
	}
	lines = append(lines, padSvpHead("}", ""))

	warnings := append([]string(nil), doc.warnings...)
	if totalDroppedOverlap > 0 {
		warnings = append(warnings, fmt.Sprintf("合并了 %d 处同刻重叠音符（保留最高音）", totalDroppedOverlap))
	}
	if thinnedTempos > 0 {
		warnings = append(warnings, fmt.Sprintf("自动抽稀了 %d 处密集/微幅曲速点", thinnedTempos))
	}
	if totalSplits > 0 {
		warnings = append(warnings, fmt.Sprintf("将 %d 个超过两小节的长持音自动拆分为连音续唱（歌词 -）", totalSplits))
	}

	logParts := []string{
		fmt.Sprintf("已导入 .svp：%d 条声部 / %d 个音符（调号 |= %s）", len(encoded), totalNotes, ks.keyToken),
	}
	if totalTriplets > 0 {
		logParts = append(logParts, fmt.Sprintf("三连音 %d 组", totalTriplets))
	}
	if doc.skippedAudioTracks > 0 {
		logParts = append(logParts, fmt.Sprintf("跳过 %d 条音频伴奏轨", doc.skippedAudioTracks))
	}
	if totalSkippedBreath > 0 {
		logParts = append(logParts, fmt.Sprintf("过滤 %d 个呼吸占位", totalSkippedBreath))
	}

	return &SvpConvertResult{
		TympText:           strings.Join(lines, "\n") + "\n",
		Log:                strings.Join(logParts, " · "),
		KeyUsed:            ks.keyToken,
		TrackCount:         len(encoded),
		NoteCount:          totalNotes,
		TripletCount:       totalTriplets,
		AutoSplitCount:     totalSplits,
		SkippedAudioTracks: doc.skippedAudioTracks,
		SkippedBreathNotes: totalSkippedBreath,
		SkippedMutedNotes:  totalSkippedMuted,
		DroppedOverlaps:    totalDroppedOverlap,
		ThinnedTempos:      thinnedTempos,
		Warnings:           warnings,
	}, nil
}

// InspectSvpFile reads a local `.svp` file from disk (bounded to 64 MiB) and inspects its tracks/metadata.
func (p *Pipeline) InspectSvpFile(srcPath string) (*SvpInspectResult, error) {
	info, err := os.Stat(srcPath)
	if err != nil {
		return nil, fmt.Errorf("无法读取 .svp 文件: %w", err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("目标路径是文件夹而非 .svp 文件")
	}
	if info.Size() == 0 {
		return nil, fmt.Errorf("SVP 文件为空（0 字节），已拒绝读取")
	}
	if info.Size() > MaxSvpFileBytes {
		return nil, fmt.Errorf("SVP 文件超过 64 MiB 上限，已拒绝读取")
	}
	data, err := os.ReadFile(srcPath)
	if err != nil {
		return nil, err
	}
	return InspectSvpBytes(data, filepath.Base(srcPath))
}

// ImportSvpFile converts a local `.svp` file from disk with explicit options into `.tymp`.
func (p *Pipeline) ImportSvpFile(srcPath string, opts SvpImportOptions) (*SvpConvertResult, error) {
	info, err := os.Stat(srcPath)
	if err != nil {
		return nil, fmt.Errorf("无法读取 .svp 文件: %w", err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("目标路径是文件夹而非 .svp 文件")
	}
	if info.Size() == 0 {
		return nil, fmt.Errorf("SVP 文件为空（0 字节），已拒绝导入")
	}
	if info.Size() > MaxSvpFileBytes {
		return nil, fmt.Errorf("SVP 文件超过 64 MiB 上限，已拒绝导入")
	}
	data, err := os.ReadFile(srcPath)
	if err != nil {
		return nil, err
	}
	return ConvertSvpBytes(data, filepath.Base(srcPath), opts)
}

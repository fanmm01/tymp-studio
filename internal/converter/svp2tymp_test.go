package converter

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

func converterTestCoreDir(t *testing.T) string {
	t.Helper()
	candidates := []string{
		filepath.Join("..", "..", "core"),
		filepath.Join("..", "..", "dist", "v1.7.2", "windows", "core"),
	}
	for _, c := range candidates {
		if _, err := os.Stat(filepath.Join(c, "tymp2musicxml.exe")); err == nil {
			return c
		}
		if _, err := os.Stat(filepath.Join(c, "tymp2musicxml")); err == nil {
			return c
		}
	}
	t.Skip("C99 core binaries not found; skipping C99 integration assertion")
	return ""
}

type parsedAstCheck struct {
	Diagnostics []struct {
		Severity string `json:"severity"`
		Code     string `json:"code"`
		Message  string `json:"message"`
	} `json:"diagnostics"`
	TimeSegs []struct {
		StartCol int     `json:"startCol"`
		Beats    int     `json:"beats"`
		BeatType int     `json:"beatType"`
		Fifths   int     `json:"fifths"`
		IsMinor  bool    `json:"isMinor"`
		Tempo    float64 `json:"tempo"`
	} `json:"timeSegs"`
	Voices []struct {
		IsMelody  bool `json:"isMelody"`
		IsHarmony bool `json:"isHarmony"`
		Notes     []struct {
			Col       int    `json:"col"`
			Dur       int    `json:"dur"`
			DurNum    int    `json:"durNum"`
			DurDen    int    `json:"durDen"`
			Midi      int    `json:"midi"`
			IsRest    bool   `json:"isRest"`
			IsChord   bool   `json:"isChord"`
			TieLyric  bool   `json:"tieLyric"`
			Pct       int    `json:"pct"`
			Lyric     string `json:"lyric"`
			LyricRuby string `json:"lyricRuby"`
		} `json:"notes"`
	} `json:"voices"`
}

func parseWithRealC99(t *testing.T, tympText string) parsedAstCheck {
	t.Helper()
	eng := engine.New(converterTestCoreDir(t))
	defer eng.Close()
	raw, err := eng.ParseAST(context.Background(), tympText, false)
	if err != nil {
		t.Fatalf("C99 ParseAST failed: %v\n--- .tymp ---\n%s", err, tympText)
	}
	var out parsedAstCheck
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal AST: %v", err)
	}
	for _, d := range out.Diagnostics {
		if d.Severity == "error" {
			t.Fatalf("C99 AST reported error diagnostic [%s]: %s\n--- .tymp ---\n%s", d.Code, d.Message, tympText)
		}
	}
	return out
}

func TestSvpInspectAndConvert_BasicSV2MultiTrackWithTrailingNulAndBOM(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "svp", "basic_sv2_multi_track.svp"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	// Prepend UTF-8 BOM and append trailing NUL bytes (exact real Synthesizer V Studio quirk!)
	withQuirks := append([]byte{0xEF, 0xBB, 0xBF}, raw...)
	withQuirks = append(withQuirks, 0x00, 0x00, '\n')

	insp, err := InspectSvpBytes(withQuirks, "night_light.svp")
	if err != nil {
		t.Fatalf("InspectSvpBytes failed: %v", err)
	}
	if insp.Version != 196 {
		t.Fatalf("expected version 196, got %d", insp.Version)
	}
	if insp.SkippedAudioTracks != 1 {
		t.Fatalf("expected 1 skipped audio track, got %d", insp.SkippedAudioTracks)
	}
	if len(insp.Tracks) != 2 {
		t.Fatalf("expected 2 vocal tracks, got %d", len(insp.Tracks))
	}
	if insp.Tracks[0].Name != "主唱 Lead" || insp.Tracks[0].NoteCount != 5 || insp.Tracks[0].BreathCount != 1 {
		t.Fatalf("unexpected lead track summary: %+v", insp.Tracks[0])
	}
	if insp.DeclaredKey == nil || insp.DeclaredKey.Key != "bA" {
		t.Fatalf("expected declared key bA, got %+v", insp.DeclaredKey)
	}

	res, err := ConvertSvpBytes(withQuirks, "night_light.svp", SvpImportOptions{})
	if err != nil {
		t.Fatalf("ConvertSvpBytes failed: %v", err)
	}
	if res.KeyUsed != "bA" {
		t.Fatalf("expected key bA, got %s", res.KeyUsed)
	}
	if res.TrackCount != 2 || res.NoteCount != 8 || res.SkippedBreathNotes != 1 || res.SkippedMutedNotes != 1 {
		t.Fatalf("unexpected stats: %+v", res)
	}
	if !strings.Contains(res.TympText, "褪[p:t u i]") {
		t.Fatalf("expected explicit phoneme ruby 褪[p:t u i] in output:\n%s", res.TympText)
	}

	ast := parseWithRealC99(t, res.TympText)
	if len(ast.Voices) != 2 {
		t.Fatalf("expected 2 voices in C99 AST, got %d\n%s", len(ast.Voices), res.TympText)
	}
	var leadMidis []int
	var leadLyrics []string
	var leadRubies []string
	for _, n := range ast.Voices[0].Notes {
		if n.IsRest || n.IsChord {
			continue
		}
		leadMidis = append(leadMidis, n.Midi)
		if n.TieLyric {
			leadLyrics = append(leadLyrics, "-")
		} else {
			leadLyrics = append(leadLyrics, n.Lyric)
		}
		leadRubies = append(leadRubies, n.LyricRuby)
	}
	wantMidis := []int{68, 70, 72, 75, 80}
	if len(leadMidis) != len(wantMidis) {
		t.Fatalf("lead MIDI count mismatch: got %v want %v\n%s", leadMidis, wantMidis, res.TympText)
	}
	for i := range wantMidis {
		if leadMidis[i] != wantMidis[i] {
			t.Fatalf("lead note %d MIDI mismatch: got %d want %d (all=%v)", i, leadMidis[i], wantMidis[i], leadMidis)
		}
	}
	wantLyrics := []string{"夜", "褪", "-", "光", "明"}
	for i := range wantLyrics {
		if leadLyrics[i] != wantLyrics[i] {
			t.Fatalf("lead note %d lyric mismatch: got %q want %q (all=%v)", i, leadLyrics[i], wantLyrics[i], leadLyrics)
		}
	}
	if leadRubies[1] != "p:t u i" {
		t.Fatalf("expected lead note 1 ruby 'p:t u i', got %q", leadRubies[1])
	}
}

func TestSvpConvert_SV1LibraryGroupsMeterTempoAndKeyDetect(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "svp", "sv1_library_groups_meter_tempo.svp"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	res, err := ConvertSvpBytes(raw, "sv1_demo.svp", SvpImportOptions{})
	if err != nil {
		t.Fatalf("ConvertSvpBytes failed: %v", err)
	}
	if res.KeyUsed != "G" {
		t.Fatalf("expected Krumhansl auto-detected key G, got %s", res.KeyUsed)
	}
	if res.ThinnedTempos < 1 {
		t.Fatalf("expected micro-jitter tempo 120.2 to be thinned, got thinnedTempos=%d", res.ThinnedTempos)
	}
	// Bar 0 (4/4): 4 notes; Bar 1 (6/8, clipped to 3 quarters): 3 notes ("被裁掉" clipped!); Bar 2 (3/4, +12 st): 3 notes -> 10 total!
	if res.NoteCount != 10 {
		t.Fatalf("expected 10 notes (clipped library refs), got %d\n%s", res.NoteCount, res.TympText)
	}
	if strings.Contains(res.TympText, "被裁掉") {
		t.Fatalf("note outside blickAbsoluteEnd should have been clipped!\n%s", res.TympText)
	}
	if !strings.Contains(res.TympText, "|6/8|vb138") {
		t.Fatalf("expected chained meter+tempo directive |6/8|vb138:\n%s", res.TympText)
	}
	if !strings.Contains(res.TympText, "|3/4|vb108.5") {
		t.Fatalf("expected chained meter+tempo directive |3/4|vb108.5:\n%s", res.TympText)
	}

	ast := parseWithRealC99(t, res.TympText)
	var midis []int
	for _, n := range ast.Voices[0].Notes {
		if !n.IsRest && !n.IsChord {
			midis = append(midis, n.Midi)
		}
	}
	wantMidis := []int{67, 71, 74, 78, 67, 69, 71, 79, 81, 83}
	if len(midis) != len(wantMidis) {
		t.Fatalf("SV1 MIDI count mismatch: got %v want %v\n%s", midis, wantMidis, res.TympText)
	}
	for i := range wantMidis {
		if midis[i] != wantMidis[i] {
			t.Fatalf("SV1 note %d MIDI mismatch: got %d want %d (all=%v)", i, midis[i], wantMidis[i], midis)
		}
	}
}

func TestSvpConvert_TripletsLongSustainAndAsciiEdgeLyrics(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "svp", "triplets_and_long_sustain.svp"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	res, err := ConvertSvpBytes(raw, "triplets.svp", SvpImportOptions{})
	if err != nil {
		t.Fatalf("ConvertSvpBytes failed: %v", err)
	}
	if res.TripletCount != 3 {
		t.Fatalf("expected 3 triplet groups (1-beat, held 1-beat, 2-beat), got %d\n%s", res.TripletCount, res.TympText)
	}
	if res.AutoSplitCount != 1 {
		t.Fatalf("expected 1 auto-split for 2.5-measure note, got %d\n%s", res.AutoSplitCount, res.TympText)
	}
	if !strings.Contains(res.TympText, "%123") || !strings.Contains(res.TympText, "%_56") || !strings.Contains(res.TympText, "%%176") {
		t.Fatalf("expected %%123, %%_56, and %%%%176 in output:\n%s", res.TympText)
	}
	if !strings.Contains(res.TympText, `*l|"1st a -"`) {
		t.Fatalf("expected digit-leading ASCII lyrics safely wrapped with *l|\"...\":\n%s", res.TympText)
	}

	ast := parseWithRealC99(t, res.TympText)
	if len(ast.Voices) != 2 {
		t.Fatalf("expected 2 voices, got %d", len(ast.Voices))
	}
	// Verify second voice's *l|"1st a -" bound to its 3 notes cleanly
	var v2Lyrs []string
	for _, n := range ast.Voices[1].Notes {
		if n.IsRest || n.IsChord {
			continue
		}
		if n.TieLyric {
			v2Lyrs = append(v2Lyrs, "-")
		} else {
			v2Lyrs = append(v2Lyrs, n.Lyric)
		}
	}
	if strings.Join(v2Lyrs, ",") != "1st,a,-" {
		t.Fatalf("unexpected voice 2 lyrics: %v\n%s", v2Lyrs, res.TympText)
	}
}

func TestSvpConvert_MinorKeyExactPitchRoundTripWithC99(t *testing.T) {
	// A harmonic minor scale: A4(69), B4(71), C5(72), D5(74), E5(76), F5(77), G#5(80), A5(81)
	svpJSON := `{
		"version": 196,
		"time": {"meter":[{"index":0,"numerator":4,"denominator":4}],"tempo":[{"position":0,"bpm":100}]},
		"tracks": [{
			"name": "Minor Lead",
			"mainGroup": {
				"uuid": "g1",
				"musicalScale": {"type":"Minor","root":"A"},
				"notes": [
					{"onset":0,"duration":352800000,"pitch":69,"lyrics":"啊"},
					{"onset":352800000,"duration":352800000,"pitch":71,"lyrics":"波"},
					{"onset":705600000,"duration":352800000,"pitch":72,"lyrics":"次"},
					{"onset":1058400000,"duration":352800000,"pitch":74,"lyrics":"的"},
					{"onset":1411200000,"duration":352800000,"pitch":76,"lyrics":"鹅"},
					{"onset":1764000000,"duration":352800000,"pitch":77,"lyrics":"佛"},
					{"onset":2116800000,"duration":352800000,"pitch":80,"lyrics":"哥"},
					{"onset":2469600000,"duration":352800000,"pitch":81,"lyrics":"哈"}
				]
			},
			"mainRef": {"groupID":"g1","blickAbsoluteBegin":0,"blickAbsoluteEnd":-1,"blickOffset":0,"pitchOffset":0,"isInstrumental":false},
			"groups": []
		}]
	}`
	res, err := ConvertSvpBytes([]byte(svpJSON), "minor.svp", SvpImportOptions{KeyMode: "svp"})
	if err != nil {
		t.Fatalf("ConvertSvpBytes minor failed: %v", err)
	}
	if res.KeyUsed != "Am" {
		t.Fatalf("expected Am, got %s", res.KeyUsed)
	}
	ast := parseWithRealC99(t, res.TympText)
	want := []int{69, 71, 72, 74, 76, 77, 80, 81}
	var got []int
	for _, n := range ast.Voices[0].Notes {
		if !n.IsRest && !n.IsChord {
			got = append(got, n.Midi)
		}
	}
	if len(got) != len(want) {
		t.Fatalf("minor scale count mismatch: got %v want %v\n%s", got, want, res.TympText)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("minor scale note %d mismatch: got %d want %d (all=%v)\n%s", i, got[i], want[i], got, res.TympText)
		}
	}
}

func TestSvpRoundTrip_TympToSvpToTympPreservesNotesLyricsAndPhonemes(t *testing.T) {
	coreDir := converterTestCoreDir(t)
	eng := engine.New(coreDir)
	defer eng.Close()
	exp := sv2.NewExporter(eng)

	origTymp := strings.Join([]string{
		"往返验真曲 by Tymp",
		"instruments: PNO",
		"#timestamp:                                                     |||   .   .   .   |   .   .   .   |",
		"{ |4/4 |=bA |vb104 }                                            ||                |vb128",
		"chords,eg.C,Am,Bmin7:                                           ||",
		"                                                                ||            '               '",
		"/*LV.pitch range of 1st note:*/ >4                              ||1   2   3   5   6   5   3   1   ",
		"                                                                ||                -",
		"/*lyrics*/                                                      ||春 褪[p:t u i] - 归 去 来 兮 梦",
		"                                                                ||",
		"[/*Harmony*/ >4                                                 ||3   4   5   7   1   7   5   3   ",
		"                                                                ||",
		"/*lyrics*/                                                      ||春 褪 - 归 去 来 兮 梦",
		"}                                                               ||",
	}, "\n") + "\n"

	origAst := parseWithRealC99(t, origTymp)
	svpBytes, _, err := exp.ExportBytes(context.Background(), origTymp, sv2.ExportOptions{
		VocalsOnly: true,
		Language:   "mandarin",
		Seed:       42,
	})
	if err != nil {
		t.Fatalf("ExportBytes .svp failed: %v", err)
	}

	reimp, err := ConvertSvpBytes(svpBytes, "roundtrip.svp", SvpImportOptions{})
	if err != nil {
		t.Fatalf("ConvertSvpBytes roundtrip failed: %v", err)
	}
	reAst := parseWithRealC99(t, reimp.TympText)

	if len(reAst.Voices) != len(origAst.Voices) {
		t.Fatalf("voice count mismatch: got %d want %d\n%s", len(reAst.Voices), len(origAst.Voices), reimp.TympText)
	}
	for vi := range origAst.Voices {
		var origMidis, reMidis []int
		var origLyrs, reLyrs []string
		for _, n := range origAst.Voices[vi].Notes {
			if n.IsRest || n.IsChord {
				continue
			}
			origMidis = append(origMidis, n.Midi)
			if n.TieLyric {
				origLyrs = append(origLyrs, "-")
			} else {
				origLyrs = append(origLyrs, n.Lyric)
			}
		}
		for _, n := range reAst.Voices[vi].Notes {
			if n.IsRest || n.IsChord {
				continue
			}
			reMidis = append(reMidis, n.Midi)
			if n.TieLyric {
				reLyrs = append(reLyrs, "-")
			} else {
				reLyrs = append(reLyrs, n.Lyric)
			}
		}
		if len(origMidis) != len(reMidis) {
			t.Fatalf("voice %d note count mismatch: got %v want %v\n%s", vi, reMidis, origMidis, reimp.TympText)
		}
		for k := range origMidis {
			if origMidis[k] != reMidis[k] {
				t.Fatalf("voice %d note %d MIDI mismatch: got %d want %d", vi, k, reMidis[k], origMidis[k])
			}
			if origLyrs[k] != reLyrs[k] {
				t.Fatalf("voice %d note %d lyric mismatch: got %q want %q", vi, k, reLyrs[k], origLyrs[k])
			}
		}
	}
	if reAst.Voices[0].Notes[1].LyricRuby != "p:t u i" {
		t.Fatalf("expected round-tripped phoneme ruby 'p:t u i', got %q", reAst.Voices[0].Notes[1].LyricRuby)
	}
}

func TestSvpConvert_ErrorHandlingAndPartsFilter(t *testing.T) {
	if _, err := InspectSvpBytes(nil, "empty.svp"); err == nil {
		t.Fatal("expected error on empty bytes")
	}
	if _, err := InspectSvpBytes([]byte("not json"), "bad.svp"); err == nil {
		t.Fatal("expected error on non-json")
	}
	audioOnly := `{"version":196,"tracks":[{"name":"BGM","mainGroup":{"notes":[]},"mainRef":{"isInstrumental":true,"audio":{"filename":"bgm.wav"}},"groups":[]}]}`
	if _, err := ConvertSvpBytes([]byte(audioOnly), "bgm.svp", SvpImportOptions{}); err == nil {
		t.Fatal("expected error on audio-only project")
	}
	parts := ParsePartsOption("2, 1, 2, bad, 0")
	if len(parts) != 2 || parts[0] != 1 || parts[1] != 0 {
		t.Fatalf("unexpected ParsePartsOption result: %v", parts)
	}
}

func TestSvpGoldenDumpForParity(t *testing.T) {
	if os.Getenv("TYMP_DUMP_SVP_PARITY") != "1" {
		return
	}
	fixtures := []string{
		"basic_sv2_multi_track.svp",
		"sv1_library_groups_meter_tempo.svp",
		"triplets_and_long_sustain.svp",
	}
	for _, name := range fixtures {
		raw, err := os.ReadFile(filepath.Join("testdata", "svp", name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		res, err := ConvertSvpBytes(raw, name, SvpImportOptions{})
		if err != nil {
			t.Fatalf("convert %s: %v", name, err)
		}
		enc, _ := json.Marshal(res.TympText)
		t.Logf("<<<SVP_PARITY_START:%s>>>%s<<<SVP_PARITY_END:%s>>>", name, string(enc), name)
	}
}

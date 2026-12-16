package sv2

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"tymp-studio/internal/engine"
)

// ExportOptions mirrors the pure C99 core/tymp2svp.exe CLI flags (Decision D5).
// All .svp generation math, tie-merging, blicks conversion, lyric cleaning,
// SMF tempo parsing, and 9-lane cubic automation curves execute in core/tymp2svp.c.
type ExportOptions struct {
	WorkIdx         int    `json:"workIdx"`
	VocalsOnly      bool   `json:"vocalsOnly"`
	Tracks          []int  `json:"tracks,omitempty"`
	AutoExpr        bool   `json:"autoExpr"`
	ChordPickBottom bool   `json:"chordPickBottom"`
	Language        string `json:"language"` // mandarin | cantonese | english | japanese
	OrphanLyric     string `json:"orphanLyric,omitempty"`
	EmptyLyric      string `json:"emptyLyric,omitempty"`
	RefMidPath      string `json:"refMidPath,omitempty"`
	Seed            uint64 `json:"seed,omitempty"`
	Verbose         bool   `json:"verbose,omitempty"`
}

type Payload struct {
	Format        string         `json:"format"`
	Version       int            `json:"version"`
	QuarterBlicks int64          `json:"quarterBlicks"`
	Title         string         `json:"title"`
	Meters        []PayloadMeter `json:"meters"`
	Tempos        []PayloadTempo `json:"tempos"`
	Tracks        []PayloadTrack `json:"tracks"`
}

type PayloadMeter struct {
	Index       int `json:"index"`
	Numerator   int `json:"numerator"`
	Denominator int `json:"denominator"`
}

type PayloadTempo struct {
	Position int64   `json:"position"`
	BPM      float64 `json:"bpm"`
}

type PayloadTrack struct {
	VoiceIndex  int           `json:"voiceIndex"`
	Name        string        `json:"name"`
	GainDecibel float64       `json:"gainDecibel"`
	Pan         float64       `json:"pan"`
	Notes       []PayloadNote `json:"notes"`
}

type PayloadNote struct {
	Onset    int64  `json:"onset"`
	Duration int64  `json:"duration"`
	Pitch    int    `json:"pitch"`
	Lyrics   string `json:"lyrics"`
	Phonemes string `json:"phonemes,omitempty"`
	Ruby     string `json:"ruby,omitempty"`
}

type Exporter struct {
	eng *engine.Engine
}

func NewExporter(eng *engine.Engine) *Exporter {
	return &Exporter{eng: eng}
}

func buildArgs(inPath, outPath string, opts ExportOptions, payloadOnly bool) []string {
	args := []string{inPath, outPath}
	if len(opts.Tracks) > 0 {
		parts := make([]string, len(opts.Tracks))
		for i, t := range opts.Tracks {
			parts[i] = strconv.Itoa(t)
		}
		args = append(args, "--tracks", strings.Join(parts, ","))
	} else if opts.VocalsOnly {
		args = append(args, "--vocals-only")
	} else {
		args = append(args, "--all-tracks")
	}
	if opts.AutoExpr {
		args = append(args, "--auto-expr")
	}
	if opts.ChordPickBottom {
		args = append(args, "--chord-pick", "bottom")
	}
	lang := opts.Language
	if lang != "mandarin" && lang != "cantonese" && lang != "english" && lang != "japanese" {
		lang = "mandarin"
	}
	args = append(args, "--lang", lang)
	if opts.OrphanLyric != "" {
		args = append(args, "--orphan-lyric", opts.OrphanLyric)
	}
	if opts.EmptyLyric != "" {
		args = append(args, "--empty-lyric", opts.EmptyLyric)
	}
	if opts.RefMidPath != "" {
		args = append(args, "--ref-mid", opts.RefMidPath)
	}
	if opts.WorkIdx > 0 {
		args = append(args, "--work", strconv.Itoa(opts.WorkIdx))
	}
	if opts.Seed > 0 {
		args = append(args, "--seed", strconv.FormatUint(opts.Seed, 10))
	}
	if payloadOnly {
		args = append(args, "--emit-payload-json")
	}
	if opts.Verbose {
		args = append(args, "-v")
	}
	return args
}

// ExportFile invokes core/tymp2svp.exe to write a validated SV2 version:196 .svp file.
func (x *Exporter) ExportFile(ctx context.Context, srcTymp, dstSvp string, opts ExportOptions) (string, error) {
	exe := x.eng.BinPath("tymp2svp")
	args := buildArgs(srcTymp, dstSvp, opts, false)
	cmd := exec.CommandContext(ctx, exe, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return stderr.String(), fmt.Errorf("core/tymp2svp failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return strings.TrimSpace(stderr.String()), nil
}

// ExportBytes invokes core/tymp2svp.exe via stdin/stdout for zero-temp-file Web downloads.
func (x *Exporter) ExportBytes(ctx context.Context, tympText string, opts ExportOptions) ([]byte, string, error) {
	exe := x.eng.BinPath("tymp2svp")
	args := buildArgs("-", "-", opts, false)
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Stdin = strings.NewReader(tympText)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, stderr.String(), fmt.Errorf("core/tymp2svp failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), strings.TrimSpace(stderr.String()), nil
}

// ExtractPayload calls core/tymp2svp.exe --emit-payload-json so online sv2-realtime-bridge
// shares 100% identical cleaning, tie-merging, and blicks math with offline .svp files.
func (x *Exporter) ExtractPayload(ctx context.Context, tympText string, opts ExportOptions) (*Payload, error) {
	exe := x.eng.BinPath("tymp2svp")
	args := buildArgs("-", "-", opts, true)
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Stdin = strings.NewReader(tympText)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("core/tymp2svp payload failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	var p Payload
	if err := json.Unmarshal(stdout.Bytes(), &p); err != nil {
		return nil, fmt.Errorf("invalid payload JSON from tymp2svp: %w", err)
	}
	return &p, nil
}

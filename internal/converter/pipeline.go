package converter

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
)

type Pipeline struct {
	eng    *engine.Engine
	svpExp *sv2.Exporter
	ms4Exe string
}

type Capabilities struct {
	MuseScore4Path string `json:"museScore4Path"`
	HasMuseScore4  bool   `json:"hasMuseScore4"`
	BrowserPath    string `json:"browserPath"`
	HasJianpuPDF   bool   `json:"hasJianpuPdf"`
	HasSvpC        bool   `json:"hasSvpC"`
}

func FindMuseScore4(hint string) string {
	candidates := []string{
		hint,
		`D:\Program Files\MuseScore 4\bin\MuseScore4.exe`,
		`C:\Program Files\MuseScore 4\bin\MuseScore4.exe`,
		`/Applications/MuseScore 4.app/Contents/MacOS/mscore`,
	}
	for _, c := range candidates {
		if c != "" {
			if _, err := os.Stat(c); err == nil {
				return c
			}
		}
	}
	for _, n := range []string{"MuseScore4", "musescore4", "mscore4", "mscore"} {
		if p, err := exec.LookPath(n); err == nil {
			return p
		}
	}
	return ""
}

func New(eng *engine.Engine, svpExp *sv2.Exporter, ms4Hint string) *Pipeline {
	return &Pipeline{
		eng:    eng,
		svpExp: svpExp,
		ms4Exe: FindMuseScore4(ms4Hint),
	}
}

func (p *Pipeline) Capabilities() Capabilities {
	bp := jianpu.FindHeadlessBrowser()
	_, svpErr := os.Stat(p.eng.BinPath("tymp2svp"))
	return Capabilities{
		MuseScore4Path: p.ms4Exe,
		HasMuseScore4:  p.ms4Exe != "",
		BrowserPath:    bp,
		HasJianpuPDF:   bp != "",
		HasSvpC:        svpErr == nil,
	}
}

func (p *Pipeline) MuseScore4Path() string { return p.ms4Exe }

func (p *Pipeline) runMS4(ctx context.Context, src, dst string) error {
	if p.ms4Exe == "" {
		return fmt.Errorf("未检测到 MuseScore 4，请在设置中配置 MuseScore4.exe 路径")
	}
	cmd := exec.CommandContext(ctx, p.ms4Exe, "-o", dst, src)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("MuseScore 4 转换失败: %w (%s)", err, strings.TrimSpace(out.String()))
	}
	if _, err := os.Stat(dst); err != nil {
		return fmt.Errorf("MuseScore 4 未生成目标文件 %s", dst)
	}
	return nil
}

type ExportRequest struct {
	Format          string            `json:"format"` // tymp | expanded | musicxml | mid | mscz | pdf | jianpu-pdf | jianpu-svg | wav | mp3 | svp
	NoLyrics        bool              `json:"noLyrics"`
	MirrorDynamics  bool              `json:"mirrorDynamics"` // for .mscz (sv2-musescore-production rule)
	SvpOpts         sv2.ExportOptions `json:"svpOpts"`
	JianpuOpts      jianpu.Options    `json:"jianpuOpts"`
	OutName         string            `json:"outName,omitempty"`
}

// ExportToFile converts in-memory .tymp text to the requested format at dstPath.
func (p *Pipeline) ExportToFile(ctx context.Context, tympText string, req ExportRequest, dstPath string) (string, error) {
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return "", err
	}
	format := strings.ToLower(strings.TrimSpace(req.Format))
	switch format {
	case "tymp":
		return "saved .tymp", os.WriteFile(dstPath, []byte(tympText), 0o644)

	case "svp":
		tmpDir, err := os.MkdirTemp("", "tymp-svp-*")
		if err != nil {
			return "", err
		}
		defer os.RemoveAll(tmpDir)
		inT := filepath.Join(tmpDir, "score.tymp")
		if err := os.WriteFile(inT, []byte(tympText), 0o644); err != nil {
			return "", err
		}
		// Pure C99 core/tymp2svp.exe generates SV2 version:196 .svp directly
		return p.svpExp.ExportFile(ctx, inT, dstPath, req.SvpOpts)

	case "jianpu-pdf":
		astRaw, err := p.eng.ParseAST(ctx, tympText, req.NoLyrics)
		if err != nil {
			return "", err
		}
		return "exported jianpu PDF", jianpu.ExportPDF(ctx, astRaw, req.JianpuOpts, dstPath)

	case "jianpu-svg":
		astRaw, err := p.eng.ParseAST(ctx, tympText, req.NoLyrics)
		if err != nil {
			return "", err
		}
		res, err := jianpu.RenderSVG(astRaw, req.JianpuOpts)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("exported %d HTML/SVG page(s)", len(res.Pages)), os.WriteFile(dstPath, []byte(res.HTML), 0o644)
	}

	tmpDir, err := os.MkdirTemp("", "tymp-conv-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmpDir)
	inT := filepath.Join(tmpDir, "score.tymp")
	xmlP := filepath.Join(tmpDir, "score.musicxml")
	if err := os.WriteFile(inT, []byte(tympText), 0o644); err != nil {
		return "", err
	}
	dumpExp := (format == "expanded")
	logStr, err := p.eng.ExportMusicXML(ctx, inT, xmlP, req.NoLyrics, dumpExp, false)
	if err != nil {
		return logStr, err
	}

	switch format {
	case "musicxml":
		b, err := os.ReadFile(xmlP)
		if err != nil {
			return logStr, err
		}
		return logStr, os.WriteFile(dstPath, b, 0o644)

	case "expanded":
		expP := filepath.Join(tmpDir, "opt", "score.expanded.tymp")
		b, err := os.ReadFile(expP)
		if err != nil {
			return logStr, err
		}
		return logStr, os.WriteFile(dstPath, b, 0o644)

	case "mid", "midi":
		if p.ms4Exe != "" {
			if err := p.runMS4(ctx, xmlP, dstPath); err == nil {
				return "exported via MuseScore 4", nil
			}
		}
		// Pure Go SMF Type 1 fallback when MuseScore 4 is absent
		astRaw, err := p.eng.ParseAST(ctx, tympText, true)
		if err != nil {
			return "", err
		}
		midBytes, err := BuildSMFFromAST(astRaw)
		if err != nil {
			return "", err
		}
		return "exported via built-in SMF Type 1 writer", os.WriteFile(dstPath, midBytes, 0o644)

	case "mscz":
		if err := p.runMS4(ctx, xmlP, dstPath); err != nil {
			return logStr, err
		}
		if req.MirrorDynamics {
			_ = mirrorMsczDynamics(dstPath)
		}
		return "exported .mscz", nil

	case "pdf", "wav", "mp3":
		srcForMS4 := xmlP
		if req.MirrorDynamics && (format == "wav" || format == "mp3") {
			tmpMscz := filepath.Join(tmpDir, "score.mscz")
			if err := p.runMS4(ctx, xmlP, tmpMscz); err == nil {
				_ = mirrorMsczDynamics(tmpMscz)
				srcForMS4 = tmpMscz
			}
		}
		return "exported ." + format, p.runMS4(ctx, srcForMS4, dstPath)

	default:
		return "", fmt.Errorf("unsupported export format: %s", req.Format)
	}
}

// ImportToTymp converts .musicxml / .mxl / .mid / .mscz / .mscx into .tymp text.
func (p *Pipeline) ImportToTymp(ctx context.Context, srcPath string, parts string) (string, string, error) {
	ext := strings.ToLower(filepath.Ext(srcPath))
	if ext == ".tymp" || ext == ".txt" {
		b, err := os.ReadFile(srcPath)
		return string(b), "imported raw text", err
	}
	tmpDir, err := os.MkdirTemp("", "tymp-imp-*")
	if err != nil {
		return "", "", err
	}
	defer os.RemoveAll(tmpDir)
	xmlPath := filepath.Join(tmpDir, "in.musicxml")
	outTymp := filepath.Join(tmpDir, "out.tymp")

	switch ext {
	case ".musicxml", ".xml":
		xmlPath = srcPath
	case ".mxl":
		if err := extractMXL(srcPath, xmlPath); err != nil {
			return "", "", err
		}
	case ".mid", ".midi", ".mscz", ".mscx":
		if err := p.runMS4(ctx, srcPath, xmlPath); err != nil {
			return "", "", err
		}
	default:
		return "", "", fmt.Errorf("unsupported import format: %s", ext)
	}

	logStr, err := p.eng.ImportMusicXML(ctx, xmlPath, outTymp, parts)
	if err != nil {
		return "", logStr, err
	}
	b, err := os.ReadFile(outTymp)
	if err != nil {
		return "", logStr, err
	}
	return string(b), logStr, nil
}

func extractMXL(mxlPath, outXML string) error {
	zr, err := zip.OpenReader(mxlPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	for _, f := range zr.File {
		low := strings.ToLower(f.Name)
		if strings.HasPrefix(low, "meta-inf/") {
			continue
		}
		if strings.HasSuffix(low, ".musicxml") || strings.HasSuffix(low, ".xml") {
			rc, err := f.Open()
			if err != nil {
				return err
			}
			defer rc.Close()
			data, err := io.ReadAll(rc)
			if err != nil {
				return err
			}
			return os.WriteFile(outXML, data, 0o644)
		}
	}
	return fmt.Errorf("no MusicXML entry found inside %s", mxlPath)
}

var reStaff1Dyn = regexp.MustCompile(`(?s)<Dynamic>.*?</Dynamic>`)

// mirrorMsczDynamics copies macro <Dynamic> tags from Staff 1 into other staves if missing
// (honoring the MuseScore 4 per-staff dynamics rule).
func mirrorMsczDynamics(msczPath string) error {
	zr, err := zip.OpenReader(msczPath)
	if err != nil {
		return err
	}
	type zitem struct {
		name string
		data []byte
	}
	var items []zitem
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			zr.Close()
			return err
		}
		b, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			zr.Close()
			return err
		}
		items = append(items, zitem{name: f.Name, data: b})
	}
	zr.Close()

	// Locate primary .mscx and check if mirroring is needed
	changed := false
	for i := range items {
		if !strings.HasSuffix(strings.ToLower(items[i].name), ".mscx") {
			continue
		}
		txt := string(items[i].data)
		dyns := reStaff1Dyn.FindAllString(txt, 1)
		if len(dyns) == 0 {
			continue
		}
		// Light, safe fallback: ensure every subsequent <Staff id="N"> first measure voice has opening dynamic if none present
		reStaffOpen := regexp.MustCompile(`(<Staff id="([2-9]|[1-9][0-9]+)">\s*<Measure>\s*<voice>)`)
		txt2 := reStaffOpen.ReplaceAllStringFunc(txt, func(m string) string {
			return m + "\n          " + dyns[0]
		})
		if txt2 != txt {
			items[i].data = []byte(txt2)
			changed = true
		}
	}
	if !changed {
		return nil
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, it := range items {
		fw, err := zw.Create(it.name)
		if err != nil {
			return err
		}
		if _, err := fw.Write(it.data); err != nil {
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}
	return os.WriteFile(msczPath, buf.Bytes(), 0o644)
}

// BuildSMFFromAST emits a clean Standard MIDI File (Type 1, 480 PPQN) directly from C core AST
// so MIDI export still works even on headless servers without MuseScore 4 installed.
func BuildSMFFromAST(astRaw json.RawMessage) ([]byte, error) {
	var ast struct {
		TimeSegs []struct {
			Work     int     `json:"work"`
			StartCol int     `json:"startCol"`
			Beats    int     `json:"beats"`
			BeatType int     `json:"beatType"`
			Tempo    float64 `json:"tempo"`
		} `json:"timeSegs"`
		Voices []struct {
			NameEn  string `json:"nameEn"`
			WorkIdx int    `json:"workIdx"`
			Program int    `json:"program"`
			Kind    int    `json:"kind"`
			Notes   []struct {
				Col    int  `json:"col"`
				Dur    int  `json:"dur"`
				DurNum int  `json:"durNum"`
				DurDen int  `json:"durDen"`
				Midi   int  `json:"midi"`
				IsRest bool `json:"isRest"`
			} `json:"notes"`
		} `json:"voices"`
	}
	if err := json.Unmarshal(astRaw, &ast); err != nil {
		return nil, err
	}

	writeVLQ := func(b *bytes.Buffer, v uint32) {
		var tmp [5]byte
		n := 0
		tmp[n] = byte(v & 0x7F)
		n++
		for v >>= 7; v > 0; v >>= 7 {
			tmp[n] = byte((v & 0x7F) | 0x80)
			n++
		}
		for i := n - 1; i >= 0; i-- {
			b.WriteByte(tmp[i])
		}
	}
	type ev struct {
		tick int64
		data []byte
	}
	encodeTrack := func(evs []ev) []byte {
		sort.SliceStable(evs, func(i, j int) bool { return evs[i].tick < evs[j].tick })
		var body bytes.Buffer
		var prev int64
		for _, e := range evs {
			d := e.tick - prev
			if d < 0 {
				d = 0
			}
			writeVLQ(&body, uint32(d))
			body.Write(e.data)
			prev = e.tick
		}
		writeVLQ(&body, 0)
		body.Write([]byte{0xFF, 0x2F, 0x00})
		var out bytes.Buffer
		out.WriteString("MTrk")
		_ = binary.Write(&out, binary.BigEndian, uint32(body.Len()))
		out.Write(body.Bytes())
		return out.Bytes()
	}

	var tracks [][]byte
	// Track 0: tempo & meter map (480 PPQN => 1 col16 = 120 ticks)
	var metaEvs []ev
	bpm := 120.0
	for _, ts := range ast.TimeSegs {
		if ts.Work != 0 {
			continue
		}
		if ts.Tempo > 0 {
			bpm = ts.Tempo
		}
		uspq := uint32(60000000.0 / bpm)
		tk := int64(ts.StartCol) * 120
		metaEvs = append(metaEvs, ev{tick: tk, data: []byte{0xFF, 0x51, 0x03, byte(uspq >> 16), byte(uspq >> 8), byte(uspq)}})
	}
	if len(metaEvs) == 0 {
		uspq := uint32(500000)
		metaEvs = append(metaEvs, ev{tick: 0, data: []byte{0xFF, 0x51, 0x03, byte(uspq >> 16), byte(uspq >> 8), byte(uspq)}})
	}
	tracks = append(tracks, encodeTrack(metaEvs))

	chanIdx := 0
	for _, v := range ast.Voices {
		if v.WorkIdx != 0 {
			continue
		}
		ch := byte(9) // GM channel 10 (0-based 9) for percussion/drumkit
		if v.Kind == 0 {
			if chanIdx == 9 {
				chanIdx++
			}
			ch = byte(chanIdx % 16)
			if ch == 9 {
				ch = 10
			}
			chanIdx++
		}
		var evs []ev
		if v.Kind == 0 {
			prog := v.Program - 1
			if prog < 0 {
				prog = 0
			}
			if prog > 127 {
				prog = 127
			}
			evs = append(evs, ev{tick: 0, data: []byte{0xC0 | ch, byte(prog)}})
		}
		for _, n := range v.Notes {
			if n.IsRest || n.Midi < 0 || n.Midi > 127 {
				continue
			}
			on := int64(n.Col) * 120
			dur := int64(n.Dur) * 120
			if n.DurNum > 0 && n.DurDen > 0 {
				dur = int64(n.DurNum) * 8 / int64(n.DurDen) // 480 / 60 = 8
			}
			if dur < 1 {
				dur = 1
			}
			evs = append(evs, ev{tick: on, data: []byte{0x90 | ch, byte(n.Midi), 92}})
			evs = append(evs, ev{tick: on + dur, data: []byte{0x80 | ch, byte(n.Midi), 0}})
		}
		tracks = append(tracks, encodeTrack(evs))
	}

	var smf bytes.Buffer
	smf.WriteString("MThd")
	_ = binary.Write(&smf, binary.BigEndian, uint32(6))
	_ = binary.Write(&smf, binary.BigEndian, uint16(1))
	_ = binary.Write(&smf, binary.BigEndian, uint16(len(tracks)))
	_ = binary.Write(&smf, binary.BigEndian, uint16(480))
	for _, t := range tracks {
		smf.Write(t)
	}
	return smf.Bytes(), nil
}

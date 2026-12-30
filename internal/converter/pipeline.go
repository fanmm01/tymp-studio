package converter

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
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
		`/opt/musescore4/mscore4-headless`,
		`/usr/local/bin/mscore4`,
		`/opt/musescore4/squashfs-root/AppRun`,
	}
	for _, c := range candidates {
		if c != "" {
			if _, err := os.Stat(c); err == nil {
				return c
			}
		}
	}
	for _, n := range []string{"MuseScore4", "musescore4", "mscore4", "mscore4portable", "mscore"} {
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
	var cmd *exec.Cmd
	headlessLinux := runtime.GOOS == "linux" && os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == ""
	isWrapper := strings.Contains(strings.ToLower(filepath.Base(p.ms4Exe)), "headless")
	if headlessLinux && !isWrapper {
		if xvfb, err := exec.LookPath("xvfb-run"); err == nil {
			cmd = exec.CommandContext(ctx, xvfb, "-a", "-s", "-screen 0 1280x800x24", p.ms4Exe, "-o", dst, src)
		}
	}
	if cmd == nil {
		cmd = exec.CommandContext(ctx, p.ms4Exe, "-o", dst, src)
		if headlessLinux && os.Getenv("QT_QPA_PLATFORM") == "" {
			cmd.Env = append(os.Environ(), "QT_QPA_PLATFORM=offscreen")
		}
	}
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
	Format         string            `json:"format"` // tymp | expanded | musicxml | mid | mscz | pdf | jianpu-pdf | jianpu-svg | wav | mp3 | svp
	NoLyrics       bool              `json:"noLyrics"`
	MirrorDynamics bool              `json:"mirrorDynamics"` // for .mscz (sv2-musescore-production rule)
	WorkIdx        *int              `json:"workIdx,omitempty"`
	AllWorks       bool              `json:"allWorks,omitempty"`
	SvpOpts        sv2.ExportOptions `json:"svpOpts"`
	JianpuOpts     jianpu.Options    `json:"jianpuOpts"`
	OutName        string            `json:"outName,omitempty"`
}

// ExportOutcome describes the actual produced file (including when multi-work exports are zipped).
type ExportOutcome struct {
	ActualPath string
	IsZip      bool
	WorkCount  int
	Log        string
}

func listGeneratedWorkXMLs(tmpDir string) []string {
	var out []string
	first := filepath.Join(tmpDir, "score.musicxml")
	if _, err := os.Stat(first); err == nil {
		out = append(out, first)
	}
	for idx := 2; idx <= 128; idx++ {
		cand := filepath.Join(tmpDir, fmt.Sprintf("score-%d.musicxml", idx))
		if _, err := os.Stat(cand); err == nil {
			out = append(out, cand)
		} else {
			break
		}
	}
	return out
}

func writeZipEntries(dstZip string, items []struct{ name, src string }) error {
	f, err := os.Create(dstZip)
	if err != nil {
		return err
	}
	zw := zip.NewWriter(f)
	for _, it := range items {
		data, err := os.ReadFile(it.src)
		if err != nil {
			_ = zw.Close()
			_ = f.Close()
			_ = os.Remove(dstZip)
			return err
		}
		fw, err := zw.Create(it.name)
		if err != nil {
			_ = zw.Close()
			_ = f.Close()
			_ = os.Remove(dstZip)
			return err
		}
		if _, err := fw.Write(data); err != nil {
			_ = zw.Close()
			_ = f.Close()
			_ = os.Remove(dstZip)
			return err
		}
	}
	if err := zw.Close(); err != nil {
		_ = f.Close()
		_ = os.Remove(dstZip)
		return err
	}
	return f.Close()
}

func (p *Pipeline) exportSingleWorkFromXML(ctx context.Context, tympText, format, xmlPath, tmpDir, dstPath string, workIdx int, req ExportRequest) (string, error) {
	switch format {
	case "musicxml":
		b, err := os.ReadFile(xmlPath)
		if err != nil {
			return "", err
		}
		return "exported .musicxml", os.WriteFile(dstPath, b, 0o644)

	case "mid", "midi":
		if p.ms4Exe != "" {
			if err := p.runMS4(ctx, xmlPath, dstPath); err == nil {
				return "exported via MuseScore 4", nil
			}
		}
		astRaw, err := p.eng.ParseAST(ctx, tympText, true)
		if err != nil {
			return "", err
		}
		midBytes, err := BuildSMFFromASTForWork(astRaw, workIdx)
		if err != nil {
			return "", err
		}
		return "exported via built-in SMF Type 1 writer", os.WriteFile(dstPath, midBytes, 0o644)

	case "mscz":
		if err := p.runMS4(ctx, xmlPath, dstPath); err != nil {
			return "", err
		}
		if req.MirrorDynamics {
			_ = mirrorMsczDynamics(dstPath)
		}
		return "exported .mscz", nil

	case "pdf", "wav", "mp3":
		srcForMS4 := xmlPath
		if req.MirrorDynamics && (format == "wav" || format == "mp3") {
			tmpMscz := filepath.Join(tmpDir, fmt.Sprintf("score_w%d.mscz", workIdx))
			if err := p.runMS4(ctx, xmlPath, tmpMscz); err == nil {
				_ = mirrorMsczDynamics(tmpMscz)
				srcForMS4 = tmpMscz
			}
		}
		return "exported ." + format, p.runMS4(ctx, srcForMS4, dstPath)

	default:
		return "", fmt.Errorf("unsupported export format: %s", req.Format)
	}
}

// ExportToFile converts in-memory .tymp text to the requested format at dstPath.
func (p *Pipeline) ExportToFile(ctx context.Context, tympText string, req ExportRequest, dstPath string) (string, error) {
	out, err := p.ExportToFileEx(ctx, tympText, req, dstPath)
	return out.Log, err
}

func countASTWorks(astRaw json.RawMessage) int {
	var parsed struct {
		Works []json.RawMessage `json:"works"`
	}
	if err := json.Unmarshal(astRaw, &parsed); err != nil || len(parsed.Works) == 0 {
		return 1
	}
	return len(parsed.Works)
}

func makeZipTarget(dstPath, defaultExt string) (zipDst, baseStem, entryExt string) {
	entryExt = filepath.Ext(dstPath)
	if entryExt == "" || strings.EqualFold(entryExt, ".zip") {
		entryExt = defaultExt
	}
	baseStem = strings.TrimSuffix(filepath.Base(dstPath), filepath.Ext(dstPath))
	if baseStem == "" {
		baseStem = "score"
	}
	zipDst = dstPath
	if !strings.EqualFold(filepath.Ext(zipDst), ".zip") {
		zipDst = strings.TrimSuffix(dstPath, filepath.Ext(dstPath)) + ".zip"
	}
	return zipDst, baseStem, entryExt
}

func isSupportedExportFormat(format string) bool {
	switch format {
	case "tymp", "expanded", "svp", "musicxml", "mid", "midi", "mscz", "pdf", "wav", "mp3", "jianpu-svg", "jianpu-pdf":
		return true
	default:
		return false
	}
}

// ExportToFileEx converts in-memory .tymp text, supporting explicit single-work selection (`req.WorkIdx`)
// and automatic multi-work ZIP packaging when `req.AllWorks` is true or a multi-work score omits `req.WorkIdx`.
func (p *Pipeline) ExportToFileEx(ctx context.Context, tympText string, req ExportRequest, dstPath string) (ExportOutcome, error) {
	format := strings.ToLower(strings.TrimSpace(req.Format))
	if !isSupportedExportFormat(format) {
		return ExportOutcome{}, fmt.Errorf("unknown format: %s", req.Format)
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return ExportOutcome{}, err
	}
	switch format {
	case "tymp":
		return ExportOutcome{ActualPath: dstPath, WorkCount: 1, Log: "saved .tymp"}, os.WriteFile(dstPath, []byte(tympText), 0o644)

	case "svp":
		tmpDir, err := os.MkdirTemp("", "tymp-svp-*")
		if err != nil {
			return ExportOutcome{}, err
		}
		defer os.RemoveAll(tmpDir)
		inT := filepath.Join(tmpDir, "score.tymp")
		if err := os.WriteFile(inT, []byte(tympText), 0o644); err != nil {
			return ExportOutcome{}, err
		}
		nWorks := 1
		if astRaw, aerr := p.eng.ParseAST(ctx, tympText, true); aerr == nil {
			nWorks = countASTWorks(astRaw)
		}
		bundleAll := nWorks > 1 && (req.AllWorks || (req.WorkIdx == nil && req.SvpOpts.WorkIdx == 0))
		if bundleAll {
			zipDst, baseStem, ext := makeZipTarget(dstPath, ".svp")
			var zipItems []struct{ name, src string }
			for wi := 0; wi < nWorks; wi++ {
				opts := req.SvpOpts
				opts.WorkIdx = wi
				entryName := fmt.Sprintf("%s%s", baseStem, ext)
				if wi > 0 {
					entryName = fmt.Sprintf("%s-%d%s", baseStem, wi+1, ext)
				}
				tmpOut := filepath.Join(tmpDir, fmt.Sprintf("out_%d%s", wi+1, ext))
				if _, err := p.svpExp.ExportFile(ctx, inT, tmpOut, opts); err != nil {
					return ExportOutcome{}, fmt.Errorf("导出第 %d 首作品 .svp 失败: %w", wi+1, err)
				}
				zipItems = append(zipItems, struct{ name, src string }{name: entryName, src: tmpOut})
			}
			if err := writeZipEntries(zipDst, zipItems); err != nil {
				return ExportOutcome{}, err
			}
			return ExportOutcome{
				ActualPath: zipDst,
				IsZip:      true,
				WorkCount:  nWorks,
				Log:        fmt.Sprintf("已将全部 %d 首作品 .svp 打包导出为 ZIP (%s)", nWorks, filepath.Base(zipDst)),
			}, nil
		}
		svpOpts := req.SvpOpts
		if req.WorkIdx != nil {
			if *req.WorkIdx < 0 || *req.WorkIdx >= nWorks {
				return ExportOutcome{}, fmt.Errorf("作品索引 workIdx=%d 超出范围（共 %d 首作品，有效范围 0..%d）", *req.WorkIdx, nWorks, nWorks-1)
			}
			svpOpts.WorkIdx = *req.WorkIdx
		}
		logStr, err := p.svpExp.ExportFile(ctx, inT, dstPath, svpOpts)
		return ExportOutcome{ActualPath: dstPath, WorkCount: nWorks, Log: logStr}, err

	case "jianpu-pdf":
		astRaw, err := p.eng.ParseAST(ctx, tympText, req.NoLyrics)
		if err != nil {
			return ExportOutcome{}, err
		}
		nWorks := countASTWorks(astRaw)
		bundleAll := nWorks > 1 && (req.AllWorks || (req.WorkIdx == nil && req.JianpuOpts.WorkIdx == 0))
		if bundleAll {
			tmpDir, err := os.MkdirTemp("", "tymp-jppdf-*")
			if err != nil {
				return ExportOutcome{}, err
			}
			defer os.RemoveAll(tmpDir)
			zipDst, baseStem, ext := makeZipTarget(dstPath, ".pdf")
			var zipItems []struct{ name, src string }
			for wi := 0; wi < nWorks; wi++ {
				opts := req.JianpuOpts
				opts.WorkIdx = wi
				entryName := fmt.Sprintf("%s%s", baseStem, ext)
				if wi > 0 {
					entryName = fmt.Sprintf("%s-%d%s", baseStem, wi+1, ext)
				}
				tmpOut := filepath.Join(tmpDir, fmt.Sprintf("out_%d%s", wi+1, ext))
				if err := jianpu.ExportPDF(ctx, astRaw, opts, tmpOut); err != nil {
					return ExportOutcome{}, fmt.Errorf("导出第 %d 首作品简谱 PDF 失败: %w", wi+1, err)
				}
				zipItems = append(zipItems, struct{ name, src string }{name: entryName, src: tmpOut})
			}
			if err := writeZipEntries(zipDst, zipItems); err != nil {
				return ExportOutcome{}, err
			}
			return ExportOutcome{
				ActualPath: zipDst,
				IsZip:      true,
				WorkCount:  nWorks,
				Log:        fmt.Sprintf("已将全部 %d 首作品简谱 PDF 打包导出为 ZIP (%s)", nWorks, filepath.Base(zipDst)),
			}, nil
		}
		jpOpts := req.JianpuOpts
		if req.WorkIdx != nil {
			if *req.WorkIdx < 0 || *req.WorkIdx >= nWorks {
				return ExportOutcome{}, fmt.Errorf("作品索引 workIdx=%d 超出范围（共 %d 首作品，有效范围 0..%d）", *req.WorkIdx, nWorks, nWorks-1)
			}
			jpOpts.WorkIdx = *req.WorkIdx
		}
		err = jianpu.ExportPDF(ctx, astRaw, jpOpts, dstPath)
		return ExportOutcome{ActualPath: dstPath, WorkCount: nWorks, Log: "exported jianpu PDF"}, err

	case "jianpu-svg":
		astRaw, err := p.eng.ParseAST(ctx, tympText, req.NoLyrics)
		if err != nil {
			return ExportOutcome{}, err
		}
		nWorks := countASTWorks(astRaw)
		bundleAll := nWorks > 1 && (req.AllWorks || (req.WorkIdx == nil && req.JianpuOpts.WorkIdx == 0))
		if bundleAll {
			tmpDir, err := os.MkdirTemp("", "tymp-jpsvg-*")
			if err != nil {
				return ExportOutcome{}, err
			}
			defer os.RemoveAll(tmpDir)
			zipDst, baseStem, ext := makeZipTarget(dstPath, ".html")
			var zipItems []struct{ name, src string }
			for wi := 0; wi < nWorks; wi++ {
				opts := req.JianpuOpts
				opts.WorkIdx = wi
				entryName := fmt.Sprintf("%s%s", baseStem, ext)
				if wi > 0 {
					entryName = fmt.Sprintf("%s-%d%s", baseStem, wi+1, ext)
				}
				res, err := jianpu.RenderSVG(astRaw, opts)
				if err != nil {
					return ExportOutcome{}, fmt.Errorf("导出第 %d 首作品简谱 HTML/SVG 失败: %w", wi+1, err)
				}
				tmpOut := filepath.Join(tmpDir, fmt.Sprintf("out_%d%s", wi+1, ext))
				if err := os.WriteFile(tmpOut, []byte(res.HTML), 0o644); err != nil {
					return ExportOutcome{}, err
				}
				zipItems = append(zipItems, struct{ name, src string }{name: entryName, src: tmpOut})
			}
			if err := writeZipEntries(zipDst, zipItems); err != nil {
				return ExportOutcome{}, err
			}
			return ExportOutcome{
				ActualPath: zipDst,
				IsZip:      true,
				WorkCount:  nWorks,
				Log:        fmt.Sprintf("已将全部 %d 首作品简谱 HTML/SVG 打包导出为 ZIP (%s)", nWorks, filepath.Base(zipDst)),
			}, nil
		}
		jpOpts := req.JianpuOpts
		if req.WorkIdx != nil {
			if *req.WorkIdx < 0 || *req.WorkIdx >= nWorks {
				return ExportOutcome{}, fmt.Errorf("作品索引 workIdx=%d 超出范围（共 %d 首作品，有效范围 0..%d）", *req.WorkIdx, nWorks, nWorks-1)
			}
			jpOpts.WorkIdx = *req.WorkIdx
		}
		res, err := jianpu.RenderSVG(astRaw, jpOpts)
		if err != nil {
			return ExportOutcome{}, err
		}
		return ExportOutcome{
			ActualPath: dstPath,
			WorkCount:  nWorks,
			Log:        fmt.Sprintf("exported %d HTML/SVG page(s)", len(res.Pages)),
		}, os.WriteFile(dstPath, []byte(res.HTML), 0o644)
	}

	tmpDir, err := os.MkdirTemp("", "tymp-conv-*")
	if err != nil {
		return ExportOutcome{}, err
	}
	defer os.RemoveAll(tmpDir)
	inT := filepath.Join(tmpDir, "score.tymp")
	xmlP := filepath.Join(tmpDir, "score.musicxml")
	if err := os.WriteFile(inT, []byte(tympText), 0o644); err != nil {
		return ExportOutcome{}, err
	}
	dumpExp := (format == "expanded")
	logStr, err := p.eng.ExportMusicXML(ctx, inT, xmlP, req.NoLyrics, dumpExp, false)
	if err != nil {
		return ExportOutcome{Log: logStr}, err
	}
	if format == "expanded" {
		expP := filepath.Join(tmpDir, "opt", "score.expanded.tymp")
		b, err := os.ReadFile(expP)
		if err != nil {
			return ExportOutcome{Log: logStr}, err
		}
		return ExportOutcome{ActualPath: dstPath, WorkCount: 1, Log: logStr}, os.WriteFile(dstPath, b, 0o644)
	}

	xmls := listGeneratedWorkXMLs(tmpDir)
	if len(xmls) == 0 {
		return ExportOutcome{Log: logStr}, fmt.Errorf("C 转换器未生成任何 MusicXML 文件")
	}

	// Explicit single-work selection
	if req.WorkIdx != nil && !req.AllWorks {
		wi := *req.WorkIdx
		if wi < 0 || wi >= len(xmls) {
			return ExportOutcome{Log: logStr}, fmt.Errorf("作品索引 workIdx=%d 超出范围（共 %d 首作品，有效范围 0..%d）", wi, len(xmls), len(xmls)-1)
		}
		sLog, err := p.exportSingleWorkFromXML(ctx, tympText, format, xmls[wi], tmpDir, dstPath, wi, req)
		return ExportOutcome{ActualPath: dstPath, WorkCount: len(xmls), Log: strings.TrimSpace(logStr + " " + sLog)}, err
	}

	// Single work present: export directly without wrapping in ZIP
	if len(xmls) == 1 {
		sLog, err := p.exportSingleWorkFromXML(ctx, tympText, format, xmls[0], tmpDir, dstPath, 0, req)
		return ExportOutcome{ActualPath: dstPath, WorkCount: 1, Log: strings.TrimSpace(logStr + " " + sLog)}, err
	}

	// Multiple works present AND (AllWorks || WorkIdx == nil): package ALL works into a .zip archive
	// so subsequent works are never silently dropped!
	ext := filepath.Ext(dstPath)
	if ext == "" || strings.EqualFold(ext, ".zip") {
		if format == "midi" {
			ext = ".mid"
		} else {
			ext = "." + format
		}
	}
	baseStem := strings.TrimSuffix(filepath.Base(dstPath), filepath.Ext(dstPath))
	if baseStem == "" {
		baseStem = "score"
	}
	zipDst := dstPath
	if !strings.EqualFold(filepath.Ext(zipDst), ".zip") {
		zipDst = strings.TrimSuffix(dstPath, filepath.Ext(dstPath)) + ".zip"
	}
	var zipItems []struct{ name, src string }
	for wi, xPath := range xmls {
		entryName := fmt.Sprintf("%s%s", baseStem, ext)
		if wi > 0 {
			entryName = fmt.Sprintf("%s-%d%s", baseStem, wi+1, ext)
		}
		tmpOut := filepath.Join(tmpDir, fmt.Sprintf("out_%d%s", wi+1, ext))
		if _, err := p.exportSingleWorkFromXML(ctx, tympText, format, xPath, tmpDir, tmpOut, wi, req); err != nil {
			return ExportOutcome{Log: logStr}, fmt.Errorf("导出第 %d 首作品失败: %w", wi+1, err)
		}
		zipItems = append(zipItems, struct{ name, src string }{name: entryName, src: tmpOut})
	}
	if err := writeZipEntries(zipDst, zipItems); err != nil {
		return ExportOutcome{Log: logStr}, err
	}
	return ExportOutcome{
		ActualPath: zipDst,
		IsZip:      true,
		WorkCount:  len(xmls),
		Log:        fmt.Sprintf("已将全部 %d 首作品打包导出为 ZIP (%s)", len(xmls), filepath.Base(zipDst)),
	}, nil
}

// ImportToTymp converts .tymp / .txt / .svp / .musicxml / .mxl / .mid / .mscz / .mscx into .tymp text.
func (p *Pipeline) ImportToTymp(ctx context.Context, srcPath string, parts string) (string, string, error) {
	ext := strings.ToLower(filepath.Ext(srcPath))
	if ext == ".tymp" || ext == ".txt" {
		b, err := os.ReadFile(srcPath)
		if err != nil {
			return "", "", err
		}
		if len(b) == 0 {
			return "", "", fmt.Errorf("导入的文件为空（0 字节），已拒绝导入")
		}
		txt, encNote, err := decodeTextBytes(b)
		if err != nil {
			return "", "", err
		}
		return txt, encNote, nil
	}
	if ext == ".svp" {
		res, err := p.ImportSvpFile(srcPath, SvpImportOptions{
			TrackIndices: ParsePartsOption(parts),
		})
		if err != nil {
			return "", "", err
		}
		return res.TympText, res.Log, nil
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

func decodeTextBytes(b []byte) (string, string, error) {
	// UTF-8 BOM
	if len(b) >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF {
		b = b[3:]
	}
	// UTF-16 LE BOM
	if len(b) >= 2 && b[0] == 0xFF && b[1] == 0xFE {
		u16 := make([]uint16, 0, (len(b)-2)/2)
		for i := 2; i+1 < len(b); i += 2 {
			u16 = append(u16, binary.LittleEndian.Uint16(b[i:i+2]))
		}
		return string(utf16.Decode(u16)), "imported UTF-16 LE (converted to UTF-8)", nil
	}
	// UTF-16 BE BOM
	if len(b) >= 2 && b[0] == 0xFE && b[1] == 0xFF {
		u16 := make([]uint16, 0, (len(b)-2)/2)
		for i := 2; i+1 < len(b); i += 2 {
			u16 = append(u16, binary.BigEndian.Uint16(b[i:i+2]))
		}
		return string(utf16.Decode(u16)), "imported UTF-16 BE (converted to UTF-8)", nil
	}
	if !utf8.Valid(b) {
		return strings.ToValidUTF8(string(b), "\uFFFD"), "imported text (replaced invalid non-UTF-8 bytes; consider re-saving as UTF-8)", nil
	}
	return string(b), "imported raw UTF-8 text", nil
}

const maxMXLEntryBytes = 128 << 20

func normalizeZipEntryPath(name string) (string, bool) {
	p := path.Clean(strings.ReplaceAll(strings.TrimSpace(name), "\\", "/"))
	p = strings.TrimPrefix(p, "/")
	p = strings.TrimPrefix(p, "./")
	if p == "" || p == "." || p == ".." || strings.HasPrefix(p, "../") {
		return "", false
	}
	return p, true
}

func readZipEntryLimited(f *zip.File, limit int64) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("MXL 归档成员 %s 解压后超过 %d MiB 上限", f.Name, limit>>20)
	}
	return data, nil
}

// extractMXL resolves the root MusicXML score declared in META-INF/container.xml per the
// MusicXML MXL specification, falling back cleanly only when container.xml is absent or empty.
func extractMXL(mxlPath, outXML string) error {
	zr, err := zip.OpenReader(mxlPath)
	if err != nil {
		return err
	}
	defer zr.Close()

	exactMap := make(map[string]*zip.File, len(zr.File))
	lowerMap := make(map[string]*zip.File, len(zr.File))
	var containerFile *zip.File
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		norm, ok := normalizeZipEntryPath(f.Name)
		if !ok {
			continue
		}
		exactMap[norm] = f
		low := strings.ToLower(norm)
		if _, exists := lowerMap[low]; !exists {
			lowerMap[low] = f
		}
		if low == "meta-inf/container.xml" {
			containerFile = f
		}
	}

	if containerFile != nil {
		if cData, err := readZipEntryLimited(containerFile, 1<<20); err == nil {
			type rootFile struct {
				FullPath  string `xml:"full-path,attr"`
				MediaType string `xml:"media-type,attr"`
			}
			var ctr struct {
				RootFiles []rootFile `xml:"rootfiles>rootfile"`
			}
			if xml.Unmarshal(cData, &ctr) == nil && len(ctr.RootFiles) > 0 {
				pick := func(match func(rootFile) bool) *zip.File {
					for _, rf := range ctr.RootFiles {
						if !match(rf) {
							continue
						}
						norm, ok := normalizeZipEntryPath(rf.FullPath)
						if !ok {
							continue
						}
						if f, found := exactMap[norm]; found {
							return f
						}
						if f, found := lowerMap[strings.ToLower(norm)]; found {
							return f
						}
					}
					return nil
				}
				chosen := pick(func(rf rootFile) bool {
					mt := strings.ToLower(strings.TrimSpace(rf.MediaType))
					return mt == "" || strings.Contains(mt, "musicxml")
				})
				if chosen == nil {
					chosen = pick(func(_ rootFile) bool { return true })
				}
				if chosen != nil {
					data, err := readZipEntryLimited(chosen, maxMXLEntryBytes)
					if err != nil {
						return err
					}
					return os.WriteFile(outXML, data, 0o644)
				}
			}
		}
	}

	// Fallback when META-INF/container.xml is absent/unresolvable: prefer .musicxml over .xml, deterministic order.
	type cand struct {
		norm string
		file *zip.File
		pref int
	}
	var cands []cand
	for norm, f := range exactMap {
		low := strings.ToLower(norm)
		if strings.HasPrefix(low, "meta-inf/") {
			continue
		}
		if strings.HasSuffix(low, ".musicxml") {
			cands = append(cands, cand{norm: norm, file: f, pref: 0})
		} else if strings.HasSuffix(low, ".xml") {
			cands = append(cands, cand{norm: norm, file: f, pref: 1})
		}
	}
	sort.Slice(cands, func(i, j int) bool {
		if cands[i].pref != cands[j].pref {
			return cands[i].pref < cands[j].pref
		}
		return cands[i].norm < cands[j].norm
	})
	if len(cands) > 0 {
		data, err := readZipEntryLimited(cands[0].file, maxMXLEntryBytes)
		if err != nil {
			return err
		}
		return os.WriteFile(outXML, data, 0o644)
	}
	return fmt.Errorf("no MusicXML entry found inside %s", mxlPath)
}

var (
	reStaff1FirstMeasure = regexp.MustCompile(`(?s)<Staff id="1">\s*<Measure\b[^>]*>(.*?)</Measure>`)
	reStaff1Dyn          = regexp.MustCompile(`(?s)<Dynamic>.*?</Dynamic>`)
	reDynamicEid         = regexp.MustCompile(`(?s)\s*<eid>.*?</eid>`)
	reOtherStaffFirstM   = regexp.MustCompile(`(?s)(<Staff id="(?:[2-9]|[1-9][0-9]+)">\s*<Measure\b[^>]*>\s*<voice>)(.*?)(</voice>)`)
)

// mirrorMsczDynamics copies ONLY an opening Measure-1 <Dynamic> from Staff 1 (with <eid> stripped)
// into subsequent staves whose Measure 1 voice does not already contain a <Dynamic>.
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
		m1 := reStaff1FirstMeasure.FindStringSubmatch(txt)
		if len(m1) < 2 {
			continue
		}
		dyns := reStaff1Dyn.FindAllString(m1[1], 1)
		if len(dyns) == 0 {
			continue
		}
		cleanDyn := reDynamicEid.ReplaceAllString(dyns[0], "")
		txt2 := reOtherStaffFirstM.ReplaceAllStringFunc(txt, func(seg string) string {
			sub := reOtherStaffFirstM.FindStringSubmatch(seg)
			if len(sub) < 4 || strings.Contains(sub[2], "<Dynamic>") {
				return seg
			}
			return sub[1] + "\n          " + cleanDyn + sub[2] + sub[3]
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

// BuildSMFFromAST emits a clean Standard MIDI File (Type 1, 480 PPQN) for work 0 directly
// from C core AST so MIDI export works even on headless servers without MuseScore 4.
func BuildSMFFromAST(astRaw json.RawMessage) ([]byte, error) {
	return BuildSMFFromASTForWork(astRaw, 0)
}

// BuildSMFFromASTForWork emits an SMF Type 1 file (480 PPQN; 1 col16 = 120 ticks, 1 tick60 = 8 ticks)
// for `workIdx`, preserving sequential tuplet group offsets (`grpId`/`grpOrd`), chord sharing,
// tie merging, meter changes (0xFF 0x58), AND mid-segment tempo directions (0xFF 0x51).
func BuildSMFFromASTForWork(astRaw json.RawMessage, workIdx int) ([]byte, error) {
	type astNote struct {
		Col      int  `json:"col"`
		Dur      int  `json:"dur"`
		DurNum   int  `json:"durNum"`
		DurDen   int  `json:"durDen"`
		GrpID    int  `json:"grpId"`
		GrpOrd   int  `json:"grpOrd"`
		Midi     int  `json:"midi"`
		IsRest   bool `json:"isRest"`
		IsChord  bool `json:"isChord"`
		TieStart bool `json:"tieStart"`
		TieStop  bool `json:"tieStop"`
	}
	var ast struct {
		TimeSegs []struct {
			Work       int     `json:"work"`
			StartCol   int     `json:"startCol"`
			Beats      int     `json:"beats"`
			BeatType   int     `json:"beatType"`
			Fifths     int     `json:"fifths"`
			IsMinor    bool    `json:"isMinor"`
			Tempo      float64 `json:"tempo"`
			TempoValid *bool   `json:"tempoValid"`
		} `json:"timeSegs"`
		Directions []struct {
			Work      int     `json:"work"`
			Col       int     `json:"col"`
			Kind      string  `json:"kind"`
			TempoKind string  `json:"tempoKind"`
			Text      string  `json:"text"`
			Tempo     float64 `json:"tempo"`
		} `json:"directions"`
		Voices []struct {
			NameEn  string    `json:"nameEn"`
			WorkIdx int       `json:"workIdx"`
			IsEmpty bool      `json:"isEmpty"`
			Program int       `json:"program"`
			Kind    int       `json:"kind"`
			Notes   []astNote `json:"notes"`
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
		tick  int64
		order int // lower emits first on identical tick (meta/program=0, noteOff=1, noteOn=2)
		data  []byte
	}
	encodeTrack := func(evs []ev) []byte {
		sort.SliceStable(evs, func(i, j int) bool {
			if evs[i].tick != evs[j].tick {
				return evs[i].tick < evs[j].tick
			}
			return evs[i].order < evs[j].order
		})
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
	// Track 0: tempo & meter map (480 PPQN => 1 col16 = 120 ticks, 1 tick60 = 8 ticks)
	var metaEvs []ev
	type rawTempoEv struct {
		col  int
		prio int
		seq  int
		kind string // exact | rit | rall | accel | ve | vr | fermata
		bpm  float64
	}
	var rawTempos []rawTempoEv
	evSeq := 0
	hasMeter := false
	lastB, lastBT := -1, -1
	lastFifths, lastMinor := 99, -1

	segs := make([]struct {
		StartCol   int
		Beats      int
		BeatType   int
		Fifths     int
		IsMinor    bool
		Tempo      float64
		TempoValid *bool
	}, 0, len(ast.TimeSegs))
	for _, ts := range ast.TimeSegs {
		if ts.Work != workIdx {
			continue
		}
		segs = append(segs, struct {
			StartCol   int
			Beats      int
			BeatType   int
			Fifths     int
			IsMinor    bool
			Tempo      float64
			TempoValid *bool
		}{ts.StartCol, ts.Beats, ts.BeatType, ts.Fifths, ts.IsMinor, ts.Tempo, ts.TempoValid})
	}
	sort.SliceStable(segs, func(i, j int) bool { return segs[i].StartCol < segs[j].StartCol })
	prevSegTempo := -1.0
	for sIdx, ts := range segs {
		tk := int64(ts.StartCol) * 120
		if tk < 0 {
			tk = 0
		}
		if ts.Beats > 0 && ts.BeatType > 0 && (ts.Beats != lastB || ts.BeatType != lastBT) {
			dd := byte(2)
			switch ts.BeatType {
			case 1:
				dd = 0
			case 2:
				dd = 1
			case 4:
				dd = 2
			case 8:
				dd = 3
			case 16:
				dd = 4
			case 32:
				dd = 5
			}
			metaEvs = append(metaEvs, ev{tick: tk, order: 0, data: []byte{0xFF, 0x58, 0x04, byte(ts.Beats), dd, 24, 8}})
			lastB, lastBT = ts.Beats, ts.BeatType
			hasMeter = true
		}
		sf := ts.Fifths
		if sf < -7 {
			sf = -7
		}
		if sf > 7 {
			sf = 7
		}
		mi := 0
		if ts.IsMinor {
			mi = 1
		}
		if sIdx == 0 || sf != lastFifths || mi != lastMinor {
			metaEvs = append(metaEvs, ev{tick: tk, order: 0, data: []byte{0xFF, 0x59, 0x02, byte(int8(sf)), byte(mi)}})
			lastFifths, lastMinor = sf, mi
		}
		explicitTempo := sIdx == 0 ||
			(ts.TempoValid != nil && *ts.TempoValid) ||
			(ts.TempoValid == nil && ts.Tempo != prevSegTempo)
		if ts.Tempo > 0 && explicitTempo {
			rawTempos = append(rawTempos, rawTempoEv{col: ts.StartCol, prio: 0, seq: evSeq, kind: "exact", bpm: ts.Tempo})
			evSeq++
		}
		if ts.Tempo > 0 {
			prevSegTempo = ts.Tempo
		}
	}
	for _, d := range ast.Directions {
		if d.Work != workIdx {
			continue
		}
		c := d.Col
		if c < 0 {
			c = 0
		}
		if d.Kind == "fermata" {
			rawTempos = append(rawTempos, rawTempoEv{col: c, prio: 1, seq: evSeq, kind: "fermata"})
			evSeq++
			continue
		}
		tk := strings.ToLower(strings.TrimSpace(d.TempoKind))
		tx := strings.ToLower(strings.TrimSpace(d.Text))
		if d.Kind != "tempo" && !(d.Kind == "words" && tk != "") {
			continue
		}
		kind := ""
		switch {
		case tk == "rit" || tk == "vi-" || strings.HasPrefix(tx, "rit") || strings.HasPrefix(tx, "vi-"):
			kind = "rit"
		case tk == "rall" || strings.HasPrefix(tx, "rall"):
			kind = "rall"
		case tk == "accel" || tk == "vi+" || strings.HasPrefix(tx, "accel") || strings.HasPrefix(tx, "vi+"):
			kind = "accel"
		case tk == "ve" || tx == "ve":
			kind = "ve"
		case tk == "vr" || tk == "atempo" || tx == "vr" || strings.Contains(tx, "tempo"):
			kind = "vr"
		case d.Tempo > 0:
			kind = "exact"
		}
		if kind != "" {
			rawTempos = append(rawTempos, rawTempoEv{col: c, prio: 1, seq: evSeq, kind: kind, bpm: d.Tempo})
			evSeq++
		}
	}
	if !hasMeter {
		metaEvs = append(metaEvs, ev{tick: 0, order: 0, data: []byte{0xFF, 0x58, 0x04, 4, 2, 24, 8}})
	}
	sort.SliceStable(rawTempos, func(i, j int) bool {
		if rawTempos[i].col != rawTempos[j].col {
			return rawTempos[i].col < rawTempos[j].col
		}
		if rawTempos[i].prio != rawTempos[j].prio {
			return rawTempos[i].prio < rawTempos[j].prio
		}
		return rawTempos[i].seq < rawTempos[j].seq
	})
	clampBpm := func(v float64) float64 {
		if v < 1 {
			return 1
		}
		if v > 960 {
			return 960
		}
		return v
	}
	measureAndBeatCols := func(col int) (int, int) {
		beats, bt := 4, 4
		for _, s := range segs {
			if s.StartCol <= col {
				if s.Beats > 0 {
					beats = s.Beats
				}
				if s.BeatType > 0 {
					bt = s.BeatType
				}
			} else {
				break
			}
		}
		bc := 16 / bt
		if bc < 1 {
			bc = 1
		}
		mc := (beats * 16) / bt
		if mc < 4 {
			mc = 4
		}
		return mc, bc
	}
	type tempoChange struct {
		tick int64
		bpm  float64
	}
	var tempoChanges []tempoChange
	pushTempo := func(col int, bpm float64) {
		tk := int64(col) * 120
		if tk < 0 {
			tk = 0
		}
		b := clampBpm(bpm)
		if len(tempoChanges) > 0 && tempoChanges[len(tempoChanges)-1].tick == tk {
			tempoChanges[len(tempoChanges)-1].bpm = b
		} else {
			tempoChanges = append(tempoChanges, tempoChange{tick: tk, bpm: b})
		}
	}
	emitRamp := func(c0, c1 int, b0, b1 float64) {
		if c1 <= c0 {
			pushTempo(c0, b1)
			return
		}
		steps := (c1 - c0) / 2
		if steps < 2 {
			steps = 2
		}
		for i := 0; i < steps; i++ {
			col := c0 + ((c1-c0)*i)/steps
			frac := float64(i) / float64(steps)
			pushTempo(col, b0+(b1-b0)*frac)
		}
		pushTempo(c1, b1)
	}
	curBpm := 120.0
	if len(segs) > 0 && segs[0].Tempo > 0 {
		curBpm = clampBpm(segs[0].Tempo)
	}
	preRampBpm := curBpm
	curCol := 0
	hasRamp := false
	rampEndCol := 0
	rampTarget := curBpm
	pushTempo(0, curBpm)
	for i, evItem := range rawTempos {
		if evItem.col > curCol && hasRamp {
			if evItem.kind != "fermata" {
				emitRamp(curCol, evItem.col, curBpm, rampTarget)
				curBpm = rampTarget
				hasRamp = false
			} else {
				endC := evItem.col
				if endC > rampEndCol {
					endC = rampEndCol
				}
				if endC > curCol && rampEndCol > curCol {
					frac := float64(endC-curCol) / float64(rampEndCol-curCol)
					midBpm := curBpm + (rampTarget-curBpm)*frac
					emitRamp(curCol, endC, curBpm, midBpm)
					curBpm = midBpm
					if endC >= rampEndCol {
						hasRamp = false
					}
				}
			}
		}
		curCol = evItem.col
		switch evItem.kind {
		case "exact":
			hasRamp = false
			if evItem.bpm > 0 {
				curBpm = clampBpm(evItem.bpm)
			}
			preRampBpm = curBpm
			pushTempo(evItem.col, curBpm)
		case "rit", "rall", "accel":
			if !hasRamp {
				preRampBpm = curBpm
			}
			factor := 0.78
			if evItem.kind == "rall" {
				factor = 0.76
			} else if evItem.kind == "accel" {
				factor = 1.18
			}
			target := clampBpm(curBpm * factor)
			if evItem.bpm > 0 && ((evItem.kind == "accel" && evItem.bpm > curBpm) || (evItem.kind != "accel" && evItem.bpm < curBpm)) {
				target = clampBpm(evItem.bpm)
			}
			mc, _ := measureAndBeatCols(evItem.col)
			endC := evItem.col + mc
			for j := i + 1; j < len(rawTempos); j++ {
				if rawTempos[j].col > evItem.col && rawTempos[j].kind != "fermata" {
					endC = rawTempos[j].col
					if rawTempos[j].kind == "exact" && rawTempos[j].bpm > 0 {
						if (evItem.kind == "accel" && rawTempos[j].bpm > curBpm) || (evItem.kind != "accel" && rawTempos[j].bpm < curBpm) {
							target = clampBpm(rawTempos[j].bpm)
						}
					}
					break
				}
			}
			hasRamp = true
			rampEndCol = endC
			rampTarget = target
		case "ve":
			hasRamp = false
			if evItem.bpm > 0 {
				curBpm = clampBpm(evItem.bpm)
			}
			pushTempo(evItem.col, curBpm)
		case "vr":
			hasRamp = false
			if evItem.bpm > 0 {
				curBpm = clampBpm(evItem.bpm)
			} else {
				curBpm = preRampBpm
			}
			preRampBpm = curBpm
			pushTempo(evItem.col, curBpm)
		case "fermata":
			_, bc := measureAndBeatCols(evItem.col)
			fermEnd := evItem.col + bc
			if i+1 < len(rawTempos) && rawTempos[i+1].col > evItem.col && rawTempos[i+1].col < fermEnd {
				fermEnd = rawTempos[i+1].col
			}
			pushTempo(evItem.col, clampBpm(curBpm/1.65))
			pushTempo(fermEnd, curBpm)
			curCol = fermEnd
		}
	}
	if hasRamp && rampEndCol > curCol {
		emitRamp(curCol, rampEndCol, curBpm, rampTarget)
	}
	lastUspq := uint32(0)
	for _, tc := range tempoChanges {
		bpm := tc.bpm
		if bpm < 1 {
			bpm = 120
		}
		uspq64 := int64(60000000.0/bpm + 0.5)
		if uspq64 > 0xFFFFFF {
			uspq64 = 0xFFFFFF
		}
		if uspq64 < 1 {
			uspq64 = 1
		}
		uspq := uint32(uspq64)
		if uspq != lastUspq {
			metaEvs = append(metaEvs, ev{tick: tc.tick, order: 0, data: []byte{0xFF, 0x51, 0x03, byte(uspq >> 16), byte(uspq >> 8), byte(uspq)}})
			lastUspq = uspq
		}
	}
	tracks = append(tracks, encodeTrack(metaEvs))

	type spanNote struct {
		on       int64
		off      int64
		midi     int
		tieStart bool
		tieStop  bool
	}

	chanIdx := 0
	for _, v := range ast.Voices {
		if v.WorkIdx != workIdx || v.IsEmpty {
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
			evs = append(evs, ev{tick: 0, order: 0, data: []byte{0xC0 | ch, byte(prog)}})
		}

		// Stable ordering preserving C core sequential tuplet groups & trailing chord attachments
		type indexedNote struct {
			idx int
			n   astNote
		}
		ordered := make([]indexedNote, len(v.Notes))
		for i, n := range v.Notes {
			ordered[i] = indexedNote{idx: i, n: n}
		}
		sort.SliceStable(ordered, func(i, j int) bool {
			a, b := ordered[i].n, ordered[j].n
			if a.Col != b.Col {
				return a.Col < b.Col
			}
			if a.GrpID != b.GrpID && a.GrpID > 0 && b.GrpID > 0 {
				return a.GrpID < b.GrpID
			}
			if a.GrpID == b.GrpID && a.GrpID > 0 && a.GrpOrd != b.GrpOrd {
				return a.GrpOrd < b.GrpOrd
			}
			return ordered[i].idx < ordered[j].idx
		})

		// Compute exact cumulative ticks per tuplet group (mirroring core/tymp2svp.c Stage 2)
		var spans []spanNote
		curGID := 0
		var grpBase, grpAccNum, grpDen, grpPrevEnd int64
		var anchorOn, anchorDur int64
		hasAnchor := false

		for _, item := range ordered {
			n := item.n
			var on, dur int64
			if n.IsChord && hasAnchor {
				on = anchorOn
				dur = anchorDur
			} else {
				dnum := int64(n.DurNum)
				dden := int64(n.DurDen)
				if dnum <= 0 {
					dc := int64(n.Dur)
					if dc <= 0 {
						dc = 1
					}
					dnum = dc * 15
					dden = 1
				}
				if dden <= 0 {
					dden = 1
				}
				if n.GrpID > 0 {
					if n.GrpID != curGID {
						curGID = n.GrpID
						grpBase = int64(n.Col) * 120
						grpAccNum = 0
						grpDen = dden
						grpPrevEnd = grpBase
					}
					if dden == grpDen {
						grpAccNum += dnum
						newEnd := grpBase + (grpAccNum*8)/grpDen
						on = grpPrevEnd
						dur = newEnd - grpPrevEnd
						grpPrevEnd = newEnd
					} else {
						grpBase = grpPrevEnd
						grpDen = dden
						grpAccNum = dnum
						newEnd := grpBase + (grpAccNum*8)/grpDen
						on = grpPrevEnd
						dur = newEnd - grpPrevEnd
						grpPrevEnd = newEnd
					}
				} else {
					curGID = 0
					on = int64(n.Col) * 120
					dur = (dnum * 8) / dden
				}
				if dur < 1 {
					dur = 1
				}
				anchorOn = on
				anchorDur = dur
				hasAnchor = true
			}

			if n.IsRest || n.Midi < 0 || n.Midi > 127 {
				continue
			}
			sn := spanNote{on: on, off: on + dur, midi: n.Midi, tieStart: n.TieStart, tieStop: n.TieStop}
			// Merge adjacent tied continuations of identical pitch
			merged := false
			if sn.tieStop {
				for k := len(spans) - 1; k >= 0; k-- {
					if spans[k].midi == sn.midi && spans[k].tieStart && sn.on >= spans[k].off-2 && sn.on <= spans[k].off+2 {
						spans[k].off = sn.off
						spans[k].tieStart = sn.tieStart
						merged = true
						break
					}
				}
			}
			if !merged {
				spans = append(spans, sn)
			}
		}

		for _, sn := range spans {
			if sn.off <= sn.on {
				sn.off = sn.on + 1
			}
			evs = append(evs, ev{tick: sn.on, order: 2, data: []byte{0x90 | ch, byte(sn.midi), 92}})
			evs = append(evs, ev{tick: sn.off, order: 1, data: []byte{0x80 | ch, byte(sn.midi), 0}})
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

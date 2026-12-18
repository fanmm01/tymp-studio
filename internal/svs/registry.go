package svs

import (
	"archive/zip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	MaxZipExtractBytes = 1600 * 1024 * 1024 // 1.6 GiB safety cap per voicebank archive
	MaxZipFiles        = 8192
)

// VoicebankInfo describes either a curated preset or a locally installed DiffSinger voicebank.
type VoicebankInfo struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Languages     []string `json:"languages"`
	ApproxSizeMB  int      `json:"approxSizeMb"`
	Homepage      string   `json:"homepage"`
	DownloadURL   string   `json:"downloadUrl,omitempty"`
	MirrorURLs    []string `json:"mirrorUrls,omitempty"`
	License       string   `json:"license"`
	Attribution   string   `json:"attribution"`
	Description   string   `json:"description"`
	Preset        bool     `json:"preset"`
	Installed     bool     `json:"installed"`
	Ready         bool     `json:"ready"` // true when acoustic + vocoder ONNX detected
	InstallDir    string   `json:"installDir,omitempty"`
	InstalledAt   string   `json:"installedAt,omitempty"`
	SizeBytes     int64    `json:"sizeBytes,omitempty"`
	SampleRate    int      `json:"sampleRate,omitempty"`
	MissingReason string   `json:"missingReason,omitempty"`
}

type localVoicebankMeta struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Languages   []string `json:"languages"`
	Homepage    string   `json:"homepage,omitempty"`
	License     string   `json:"license,omitempty"`
	Attribution string   `json:"attribution,omitempty"`
	Description string   `json:"description,omitempty"`
	InstalledAt string   `json:"installedAt"`
}

// PresetVoicebanks returns curated open-source / free-to-use OpenVPI DiffSinger voicebanks.
// Weights are NEVER bundled in Git or APK — users download on demand and honor upstream attribution.
func PresetVoicebanks() []VoicebankInfo {
	return []VoicebankInfo{
		{
			ID:           "chiaki-diffsinger",
			Name:         "CHiAKi 千亞紀",
			Languages:    []string{"mandarin", "cantonese", "japanese", "english"},
			ApproxSizeMB: 430,
			Homepage:     "https://huggingface.co/chiakic/chiaki-diffsinger",
			DownloadURL:  "https://huggingface.co/chiakic/chiaki-diffsinger/resolve/main/Chiaki.zip",
			MirrorURLs:   []string{"https://hf-mirror.com/chiakic/chiaki-diffsinger/resolve/main/Chiaki.zip"},
			License:      "OpenVPI DiffSinger · chiaki_vocoder (Apache-2.0) · 免费使用需署名",
			Attribution:  "Vocals: CHiAKi (DiffSinger)",
			Description:  "多语种（中文普通话/粤语/日语/英语等）高质量开源 DiffSinger 声库，内置 Apache-2.0 声码器。",
			Preset:       true,
		},
		{
			ID:           "qixuan-diffsinger",
			Name:         "绮萱 Qixuan",
			Languages:    []string{"mandarin"},
			ApproxSizeMB: 401,
			Homepage:     "https://github.com/yqzhishen/qixuan-diffsinger",
			DownloadURL:  "https://github.com/yqzhishen/qixuan-diffsinger/releases/download/v2.7.0/Qixuan_v2.7.0_DiffSinger_OpenUtau.zip",
			License:      "OpenVPI DiffSinger · 免费使用需署名 绮萱 Qixuan",
			Attribution:  "Vocals: 绮萱 Qixuan (DiffSinger)",
			Description:  "轻量化中文普通话清亮女声 DiffSinger 声库，适合流行与国风清唱试听。",
			Preset:       true,
		},
	}
}

func SanitizeVoicebankID(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' || r == '.' {
			b.WriteByte('-')
		}
	}
	res := strings.Trim(b.String(), "-_")
	if res == "" {
		res = fmt.Sprintf("custom-%d", time.Now().Unix())
	}
	if len(res) > 48 {
		res = res[:48]
	}
	return res
}

// InspectDir checks a voicebank directory for acoustic & vocoder ONNX models and computes total disk usage.
func InspectDir(dir string) (ready bool, sizeBytes int64, missingReason string) {
	var hasAcoustic, hasVocoder bool
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, ierr := d.Info(); ierr == nil {
			sizeBytes += info.Size()
		}
		rel, rerr := filepath.Rel(dir, p)
		if rerr != nil {
			rel = d.Name()
		}
		relLow := strings.ToLower(filepath.ToSlash(rel))
		nameLow := strings.ToLower(d.Name())
		if strings.HasSuffix(nameLow, ".onnx") {
			if strings.Contains(relLow, "vocoder") || strings.Contains(relLow, "hifigan") || strings.Contains(relLow, "nsf") {
				hasVocoder = true
			} else if strings.Contains(relLow, "acoustic") || (!strings.Contains(relLow, "dur") && !strings.Contains(relLow, "pitch") && !strings.Contains(relLow, "variance") && !strings.Contains(relLow, "linguistic") && !strings.Contains(relLow, "f0") && !strings.Contains(relLow, "spk")) {
				hasAcoustic = true
			}
		}
		return nil
	})
	switch {
	case hasAcoustic && hasVocoder:
		return true, sizeBytes, ""
	case !hasAcoustic && !hasVocoder:
		return false, sizeBytes, "缺少 acoustic.onnx 与 vocoder ONNX 模型"
	case !hasAcoustic:
		return false, sizeBytes, "缺少 acoustic.onnx 声学模型"
	default:
		return false, sizeBytes, "缺少 NSF-HiFiGAN vocoder ONNX 模型"
	}
}

func parseCharacterName(dir string) string {
	var found string
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || found != "" {
			return nil
		}
		if strings.EqualFold(d.Name(), "character.txt") {
			if b, rerr := os.ReadFile(p); rerr == nil {
				for _, line := range strings.Split(string(b), "\n") {
					line = strings.TrimSpace(line)
					if strings.HasPrefix(strings.ToLower(line), "name=") {
						found = strings.TrimSpace(line[5:])
						return filepath.SkipAll
					}
				}
			}
		}
		return nil
	})
	return found
}

// ExtractZipSafe extracts a DiffSinger voicebank archive into dstDir using a temporary
// staging directory so any zip-slip, I/O, or size-limit error never destroys an existing voicebank.
func ExtractZipSafe(zipPath, dstDir string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("打开声库压缩包失败: %w", err)
	}
	defer zr.Close()

	if len(zr.File) > MaxZipFiles {
		return fmt.Errorf("声库压缩包内文件过多（>%d）", MaxZipFiles)
	}
	parentDir := filepath.Dir(filepath.Clean(dstDir))
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return err
	}
	stageDir, err := os.MkdirTemp(parentDir, ".staging-vb-*")
	if err != nil {
		return err
	}
	cleanupStage := true
	defer func() {
		if cleanupStage {
			_ = os.RemoveAll(stageDir)
		}
	}()

	cleanRoot := filepath.Clean(stageDir) + string(os.PathSeparator)
	var totalWritten int64

	for _, f := range zr.File {
		name := filepath.FromSlash(strings.ReplaceAll(f.Name, "\\", "/"))
		if name == "" || strings.HasPrefix(name, string(os.PathSeparator)) || strings.Contains(name, "..") {
			return fmt.Errorf("检测到非法压缩包路径（zip-slip 防护拦截）: %q", f.Name)
		}
		target := filepath.Clean(filepath.Join(stageDir, name))
		if !strings.HasPrefix(target, cleanRoot) && target != filepath.Clean(stageDir) {
			return fmt.Errorf("检测到压缩包路径越界: %q", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if f.Mode()&os.ModeSymlink != 0 {
			continue // ignore symlinks inside untrusted zip archives
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = rc.Close()
			return err
		}
		lim := io.LimitReader(rc, MaxZipExtractBytes-totalWritten+1)
		n, copyErr := io.Copy(out, lim)
		_ = out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		totalWritten += n
		if totalWritten > MaxZipExtractBytes {
			return errors.New("声库解压体积超过 1.6 GiB 安全上限")
		}
	}

	// Atomically swap staging directory into dstDir (backup old copy in case Rename fails).
	var backupDir string
	if _, statErr := os.Stat(dstDir); statErr == nil {
		backupDir = filepath.Join(parentDir, fmt.Sprintf(".old-vb-%d", time.Now().UnixNano()))
		if err := os.Rename(dstDir, backupDir); err != nil {
			return err
		}
	}
	if err := os.Rename(stageDir, dstDir); err != nil {
		if backupDir != "" {
			_ = os.Rename(backupDir, dstDir)
		}
		return err
	}
	cleanupStage = false
	if backupDir != "" {
		_ = os.RemoveAll(backupDir)
	}
	return nil
}

func ListVoicebanks(vbRoot string) []VoicebankInfo {
	presets := PresetVoicebanks()
	byID := make(map[string]VoicebankInfo, len(presets)+4)
	order := make([]string, 0, len(presets)+4)
	for _, p := range presets {
		byID[p.ID] = p
		order = append(order, p.ID)
	}

	entries, err := os.ReadDir(vbRoot)
	if err == nil {
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			id := e.Name()
			dir := filepath.Join(vbRoot, id)
			ready, sizeBytes, missing := InspectDir(dir)
			var meta localVoicebankMeta
			if mb, merr := os.ReadFile(filepath.Join(dir, ".tymp-vb.json")); merr == nil {
				_ = json.Unmarshal(mb, &meta)
			}
			if cur, ok := byID[id]; ok {
				cur.Installed = true
				cur.Ready = ready
				cur.InstallDir = dir
				cur.SizeBytes = sizeBytes
				cur.InstalledAt = meta.InstalledAt
				cur.MissingReason = missing
				byID[id] = cur
			} else {
				name := strings.TrimSpace(meta.Name)
				if name == "" {
					name = parseCharacterName(dir)
				}
				if name == "" {
					name = id
				}
				langs := meta.Languages
				if len(langs) == 0 {
					langs = []string{"mandarin"}
				}
				attr := strings.TrimSpace(meta.Attribution)
				if attr == "" {
					attr = fmt.Sprintf("Vocals: %s (DiffSinger)", name)
				}
				byID[id] = VoicebankInfo{
					ID:            id,
					Name:          name,
					Languages:     langs,
					Homepage:      meta.Homepage,
					License:       meta.License,
					Attribution:   attr,
					Description:   meta.Description,
					Preset:        false,
					Installed:     true,
					Ready:         ready,
					InstallDir:    dir,
					InstalledAt:   meta.InstalledAt,
					SizeBytes:     sizeBytes,
					MissingReason: missing,
				}
				order = append(order, id)
			}
		}
	}

	out := make([]VoicebankInfo, 0, len(order))
	for _, id := range order {
		out = append(out, byID[id])
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Preset != out[j].Preset {
			return out[i].Preset
		}
		if out[i].Installed != out[j].Installed {
			return out[i].Installed
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func writeVoicebankMeta(dir string, meta localVoicebankMeta) error {
	b, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, ".tymp-vb.json"), b, 0o644)
}

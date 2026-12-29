package audiotools

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	MaxModelBytes     int64 = 600 * 1024 * 1024 // 600 MiB cap per ONNX model
	MaxAudioUploadLen int64 = 64 * 1024 * 1024  // 64 MiB cap per audio job
)

// ModelInfo describes a curated or locally installed open-source ONNX audio arranging model.
type ModelInfo struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Category     string   `json:"category"` // vocal | karaoke | instrumental | transcribe | custom
	ApproxSizeMB int      `json:"approxSizeMb"`
	Homepage     string   `json:"homepage,omitempty"`
	DownloadURL  string   `json:"downloadUrl,omitempty"`
	MirrorURLs   []string `json:"mirrorUrls,omitempty"`
	License      string   `json:"license"`
	Attribution  string   `json:"attribution,omitempty"`
	Description  string   `json:"description"`
	Preset       bool     `json:"preset"`
	Installed    bool     `json:"installed"`
	FilePath     string   `json:"filePath,omitempty"`
	InstalledAt  string   `json:"installedAt,omitempty"`
	SizeBytes    int64    `json:"sizeBytes,omitempty"`

	// MDX-Net / Basic Pitch inference metadata
	NFft       int     `json:"nFft,omitempty"`
	Hop        int     `json:"hop,omitempty"`
	DimF       int     `json:"dimF,omitempty"`
	DimT       int     `json:"dimT,omitempty"`
	Compensate float64 `json:"compensate,omitempty"`
	TargetStem string  `json:"targetStem,omitempty"` // vocals | instrumental | backing | lead_vocal
}

type localModelMeta struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Category    string  `json:"category"`
	License     string  `json:"license,omitempty"`
	Description string  `json:"description,omitempty"`
	InstalledAt string  `json:"installedAt"`
	NFft        int     `json:"nFft,omitempty"`
	Hop         int     `json:"hop,omitempty"`
	DimF        int     `json:"dimF,omitempty"`
	DimT        int     `json:"dimT,omitempty"`
	Compensate  float64 `json:"compensate,omitempty"`
	TargetStem  string  `json:"targetStem,omitempty"`
}

// PresetModels returns curated open-source ONNX models (MIT / Apache-2.0) downloaded on demand.
// Zero model weights are committed to Git or bundled into release binaries / APKs.
func PresetModels() []ModelInfo {
	return []ModelInfo{
		{
			ID:           "uvr-mdx-vocal",
			Name:         "Kim Vocal 2 (主唱/伴奏分离)",
			Category:     "vocal",
			ApproxSizeMB: 64,
			Homepage:     "https://github.com/TRvlvr/model_repo",
			DownloadURL:  "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx",
			MirrorURLs: []string{
				"https://huggingface.co/seanghay/uvr_models/resolve/main/Kim_Vocal_2.onnx",
				"https://hf-mirror.com/seanghay/uvr_models/resolve/main/Kim_Vocal_2.onnx",
			},
			License:     "MIT (UVR MDX-Net 开源模型)",
			Attribution: "Model: Kim_Vocal_2 (Ultimate Vocal Remover / MDX-Net)",
			Description: "专业级人声与伴奏分离 ONNX 模型，免 PyTorch，纯 onnxruntime 即可运行。",
			Preset:      true,
			NFft:        6144,
			Hop:         1024,
			DimF:        3072,
			DimT:        256,
			Compensate:  1.009,
			TargetStem:  "vocals",
		},
		{
			ID:           "uvr-mdx-karaoke",
			Name:         "UVR MDX-Net Karaoke 2 (主唱/和声拆分)",
			Category:     "karaoke",
			ApproxSizeMB: 52,
			Homepage:     "https://github.com/TRvlvr/model_repo",
			DownloadURL:  "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR_MDXNET_KARA_2.onnx",
			MirrorURLs: []string{
				"https://huggingface.co/seanghay/uvr_models/resolve/main/UVR_MDXNET_KARA_2.onnx",
				"https://hf-mirror.com/seanghay/uvr_models/resolve/main/UVR_MDXNET_KARA_2.onnx",
			},
			License:     "MIT (UVR MDX-Net 开源模型)",
			Attribution: "Model: UVR_MDXNET_KARA_2 (Ultimate Vocal Remover)",
			Description: "专门拆分「主唱 Lead Vocal」与「和声/伴唱 Backing Harmony」；配合 Kim Vocal 2 可一步产出主唱+和声+纯伴奏三轨。",
			Preset:      true,
			NFft:        7680,
			Hop:         1024,
			DimF:        2048,
			DimT:        256,
			Compensate:  1.035,
			TargetStem:  "backing",
		},
		{
			ID:           "uvr-mdx-inst-hq",
			Name:         "UVR MDX-Net Inst HQ 3 (高保真伴奏提取)",
			Category:     "instrumental",
			ApproxSizeMB: 56,
			Homepage:     "https://github.com/TRvlvr/model_repo",
			DownloadURL:  "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_3.onnx",
			MirrorURLs: []string{
				"https://huggingface.co/seanghay/uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx",
				"https://hf-mirror.com/seanghay/uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx",
			},
			License:     "MIT (UVR MDX-Net 开源模型)",
			Attribution: "Model: UVR-MDX-NET-Inst_HQ_3 (Ultimate Vocal Remover)",
			Description: "针对干净伴奏提取优化的 MDX-Net 模型，器乐细节保留度更高。",
			Preset:      true,
			NFft:        6144,
			Hop:         1024,
			DimF:        3072,
			DimT:        256,
			Compensate:  1.035,
			TargetStem:  "instrumental",
		},
		{
			ID:           "basic-pitch-onnx",
			Name:         "Basic Pitch ONNX (高精度复音钢琴/人声转音符)",
			Category:     "transcribe",
			ApproxSizeMB: 17,
			Homepage:     "https://github.com/spotify/basic-pitch",
			DownloadURL:  "https://raw.githubusercontent.com/spotify/basic-pitch/main/basic_pitch/saved_models/icassp_2022/nmp.onnx",
			MirrorURLs: []string{
				"https://huggingface.co/spaces/spotify/basic-pitch/resolve/main/nmp.onnx",
				"https://hf-mirror.com/spaces/spotify/basic-pitch/resolve/main/nmp.onnx",
			},
			License:     "Apache-2.0 (Spotify Audio Intelligence Lab)",
			Attribution: "Model: Basic Pitch (Spotify, Apache-2.0)",
			Description: "仅 17 MB 的轻量化多音高复音转谱神经模型，适合复杂钢琴织体与和声转录。",
			Preset:      true,
		},
	}
}

func SanitizeModelID(raw string) string {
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

var extraForbiddenPrefixes = func() []netip.Prefix {
	cidrs := []string{
		"0.0.0.0/8",      // RFC 1122 "this network"
		"100.64.0.0/10",  // RFC 6598 CGNAT / Alibaba Cloud metadata / Tailscale
		"192.0.0.0/24",   // IETF protocol assignments
		"198.18.0.0/15",  // Benchmarking
		"240.0.0.0/4",    // Reserved
		"64:ff9b::/96",   // NAT64 well-known prefix
	}
	out := make([]netip.Prefix, 0, len(cidrs))
	for _, c := range cidrs {
		if p, err := netip.ParsePrefix(c); err == nil {
			out = append(out, p)
		}
	}
	return out
}()

func isForbiddenIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	if addr, ok := netip.AddrFromSlice(ip); ok {
		addr = addr.Unmap()
		for _, pfx := range extraForbiddenPrefixes {
			if pfx.Contains(addr) {
				return true
			}
		}
	}
	return false
}

// ValidateDownloadURL enforces HTTPS-only public hosts (prevents SSRF to loopback/private/LAN/CGNAT).
func ValidateDownloadURL(rawURL string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return nil, fmt.Errorf("无效下载链接: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return nil, errors.New("仅允许通过 HTTPS 协议下载模型文件")
	}
	host := strings.TrimRight(strings.ToLower(strings.TrimSpace(u.Hostname())), ".")
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return nil, fmt.Errorf("禁止访问本机或内网主机 %q", host)
	}
	if addr, aerr := netip.ParseAddr(host); aerr == nil {
		clean := addr.WithZone("").Unmap()
		if isForbiddenIP(net.IP(clean.AsSlice())) {
			return nil, fmt.Errorf("禁止访问私网或环回地址 %q", host)
		}
	}
	return u, nil
}

func (m *Manager) modelOnnxPath(id string) (string, error) {
	cleanID := SanitizeModelID(id)
	if cleanID == "" || strings.Contains(cleanID, "..") {
		return "", errors.New("无效模型 ID")
	}
	p := filepath.Join(m.modelsDir, cleanID+".onnx")
	rel, err := filepath.Rel(m.modelsDir, p)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", errors.New("非法模型路径")
	}
	return p, nil
}

func (m *Manager) modelMetaPath(id string) string {
	return filepath.Join(m.modelsDir, SanitizeModelID(id)+".meta.json")
}

func (m *Manager) ListModels() []ModelInfo {
	presets := PresetModels()
	byID := make(map[string]ModelInfo, len(presets)+4)
	order := make([]string, 0, len(presets)+4)
	for _, p := range presets {
		byID[p.ID] = p
		order = append(order, p.ID)
	}

	entries, _ := os.ReadDir(m.modelsDir)
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(strings.ToLower(ent.Name()), ".onnx") {
			continue
		}
		id := strings.TrimSuffix(ent.Name(), filepath.Ext(ent.Name()))
		full := filepath.Join(m.modelsDir, ent.Name())
		info, err := ent.Info()
		if err != nil || info.Size() < 32 {
			continue
		}
		var meta localModelMeta
		if b, err := os.ReadFile(m.modelMetaPath(id)); err == nil {
			_ = json.Unmarshal(b, &meta)
		}
		if existing, ok := byID[id]; ok {
			existing.Installed = true
			existing.FilePath = full
			existing.SizeBytes = info.Size()
			if meta.InstalledAt != "" {
				existing.InstalledAt = meta.InstalledAt
			} else {
				existing.InstalledAt = info.ModTime().UTC().Format(time.RFC3339)
			}
			byID[id] = existing
		} else {
			cat := meta.Category
			if cat == "" {
				cat = "custom"
			}
			name := meta.Name
			if name == "" {
				name = id
			}
			byID[id] = ModelInfo{
				ID:          id,
				Name:        name,
				Category:    cat,
				License:     meta.License,
				Description: meta.Description,
				Preset:      false,
				Installed:   true,
				FilePath:    full,
				SizeBytes:   info.Size(),
				InstalledAt: meta.InstalledAt,
				NFft:        meta.NFft,
				Hop:         meta.Hop,
				DimF:        meta.DimF,
				DimT:        meta.DimT,
				Compensate:  meta.Compensate,
				TargetStem:  meta.TargetStem,
			}
			order = append(order, id)
		}
	}

	// Keep preset order first, then sort custom models deterministically
	presetCount := len(presets)
	if len(order) > presetCount {
		sort.Strings(order[presetCount:])
	}
	out := make([]ModelInfo, 0, len(order))
	for _, id := range order {
		out = append(out, byID[id])
	}
	return out
}

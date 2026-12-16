package svs

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const DefaultIdleUnloadTimeout = 120 * time.Second

type PhraseNote struct {
	Midi     int     `json:"midi"`
	StartSec float64 `json:"startSec"`
	DurSec   float64 `json:"durSec"`
	Lyric    string  `json:"lyric"`
	Ruby     string  `json:"ruby,omitempty"`
}

type RenderRequest struct {
	VoicebankID string       `json:"voicebankId"`
	Lang        string       `json:"lang"`
	Notes       []PhraseNote `json:"notes"`
}

type InstallProgress struct {
	VoicebankID string `json:"voicebankId"`
	State       string `json:"state"` // idle | downloading | extracting | done | error
	Percent     int    `json:"percent"`
	Downloaded  int64  `json:"downloadedBytes"`
	Total       int64  `json:"totalBytes"`
	Message     string `json:"message,omitempty"`
}

type Status struct {
	Available       bool             `json:"available"`
	WorkerScript    string           `json:"workerScript,omitempty"`
	PythonPath      string           `json:"pythonPath,omitempty"`
	HasOnnxRuntime  bool             `json:"hasOnnxRuntime"`
	HasPyPinyin     bool             `json:"hasPyPinyin"`
	Providers       []string         `json:"providers,omitempty"`
	WorkerLoaded    bool             `json:"workerLoaded"`
	VoicebanksDir   string           `json:"voicebanksDir"`
	Voicebanks      []VoicebankInfo  `json:"voicebanks"`
	CacheCount      int              `json:"cacheCount"`
	CacheBytes      int64            `json:"cacheBytes"`
	MaxCacheBytes   int64            `json:"maxCacheBytes"`
	InstallProgress *InstallProgress `json:"installProgress,omitempty"`
	RuntimeHint     string           `json:"runtimeHint,omitempty"`
}

type Options struct {
	DataDir      string
	PythonPath   string
	WorkerScript string
	IdleTimeout  time.Duration
}

type Manager struct {
	dataDir      string
	vbDir        string
	cache        *PhraseCache
	pythonPath   string
	workerScript string
	idleTimeout  time.Duration

	// Concurrency-1 render lock ensures low peak RAM on 3.6 GiB VPS & desktops
	renderMu   sync.Mutex
	proc       *exec.Cmd
	stdin      io.WriteCloser
	stdout     *bufio.Reader
	reqSeq     int
	idleTimer  *time.Timer
	closed     bool

	probeMu        sync.Mutex
	probed         bool
	hasOnnx        bool
	hasPyPinyin    bool
	providers      []string
	lastProbeError string

	installMu       sync.Mutex
	installProgress *InstallProgress
}

func defaultSVSDataDir() string {
	if cfg, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfg) != "" {
		return filepath.Join(cfg, "tymp-studio", "svs")
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, ".tymp-studio", "svs")
	}
	return filepath.Join(os.TempDir(), "tymp-studio-svs")
}

func resolveWorkerScript(override string) string {
	if p := strings.TrimSpace(override); p != "" {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	var cands []string
	if wd, err := os.Getwd(); err == nil {
		cands = append(cands,
			filepath.Join(wd, "svs_worker", "tymp_svs_worker.py"),
			filepath.Join(wd, "..", "svs_worker", "tymp_svs_worker.py"),
			filepath.Join(wd, "..", "..", "svs_worker", "tymp_svs_worker.py"),
		)
	}
	if exe, err := os.Executable(); err == nil {
		ed := filepath.Dir(exe)
		cands = append(cands,
			filepath.Join(ed, "svs_worker", "tymp_svs_worker.py"),
			filepath.Join(ed, "..", "svs_worker", "tymp_svs_worker.py"),
		)
	}
	for _, c := range cands {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			if abs, err := filepath.Abs(c); err == nil {
				return abs
			}
			return c
		}
	}
	return ""
}

func resolvePython(override, dataDir string) string {
	if p := strings.TrimSpace(override); p != "" {
		if found, err := exec.LookPath(p); err == nil {
			return found
		}
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	// Check dedicated venv inside dataDir first
	venvBins := []string{
		filepath.Join(dataDir, "venv", "bin", "python3"),
		filepath.Join(dataDir, "venv", "bin", "python"),
		filepath.Join(dataDir, "venv", "Scripts", "python.exe"),
	}
	for _, vb := range venvBins {
		if st, err := os.Stat(vb); err == nil && !st.IsDir() {
			return vb
		}
	}
	names := []string{"python3", "python"}
	if runtime.GOOS == "windows" {
		names = []string{"python", "python3", "py"}
	}
	for _, nm := range names {
		if found, err := exec.LookPath(nm); err == nil {
			return found
		}
	}
	return ""
}

func NewManager(opts Options) *Manager {
	dir := strings.TrimSpace(opts.DataDir)
	if dir == "" {
		dir = defaultSVSDataDir()
	}
	vbDir := filepath.Join(dir, "voicebanks")
	cacheDir := filepath.Join(dir, "cache")
	_ = os.MkdirAll(vbDir, 0o755)
	_ = os.MkdirAll(cacheDir, 0o755)
	idle := opts.IdleTimeout
	if idle <= 0 {
		idle = DefaultIdleUnloadTimeout
	}
	return &Manager{
		dataDir:      dir,
		vbDir:        vbDir,
		cache:        NewPhraseCache(cacheDir, DefaultMaxCacheBytes),
		pythonPath:   resolvePython(opts.PythonPath, dir),
		workerScript: resolveWorkerScript(opts.WorkerScript),
		idleTimeout:  idle,
	}
}

func (m *Manager) HasWorker() bool {
	return m.pythonPath != "" && m.workerScript != ""
}

func (m *Manager) Close() {
	m.renderMu.Lock()
	m.closed = true
	m.stopWorkerLocked()
	m.renderMu.Unlock()
}

func (m *Manager) stopWorkerLocked() {
	if m.idleTimer != nil {
		m.idleTimer.Stop()
		m.idleTimer = nil
	}
	if m.stdin != nil {
		_ = m.stdin.Close()
		m.stdin = nil
	}
	if m.proc != nil {
		if m.proc.Process != nil {
			_ = m.proc.Process.Kill()
		}
		_ = m.proc.Wait()
		m.proc = nil
	}
	m.stdout = nil
}

func (m *Manager) resetIdleTimerLocked() {
	if m.idleTimer != nil {
		m.idleTimer.Stop()
	}
	m.idleTimer = time.AfterFunc(m.idleTimeout, func() {
		m.renderMu.Lock()
		defer m.renderMu.Unlock()
		m.stopWorkerLocked()
	})
}

func (m *Manager) ensureWorkerLocked() error {
	if m.closed {
		return errors.New("svs manager closed")
	}
	if m.proc != nil && m.stdin != nil && m.stdout != nil {
		return nil
	}
	if !m.HasWorker() {
		return errors.New("未找到 Python 或 svs_worker/tymp_svs_worker.py，请先安装 Python 与 onnxruntime")
	}
	cmd := exec.Command(m.pythonPath, "-u", m.workerScript)
	inPipe, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	outPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = inPipe.Close()
		return err
	}
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		_ = inPipe.Close()
		return err
	}
	m.proc = cmd
	m.stdin = inPipe
	m.stdout = bufio.NewReaderSize(outPipe, 256*1024)
	m.resetIdleTimerLocked()
	return nil
}

func (m *Manager) callWorkerLocked(ctx context.Context, payload map[string]any) (map[string]any, error) {
	if err := m.ensureWorkerLocked(); err != nil {
		return nil, err
	}
	m.reqSeq++
	id := fmt.Sprintf("%d", m.reqSeq)
	payload["id"] = id
	line, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	if _, err := m.stdin.Write(append(line, '\n')); err != nil {
		m.stopWorkerLocked()
		return nil, err
	}

	type readRes struct {
		raw []byte
		err error
	}
	ch := make(chan readRes, 1)
	go func(rd *bufio.Reader) {
		b, rerr := rd.ReadBytes('\n')
		ch <- readRes{raw: b, err: rerr}
	}(m.stdout)

	select {
	case <-ctx.Done():
		m.stopWorkerLocked()
		return nil, ctx.Err()
	case rr := <-ch:
		if rr.err != nil {
			m.stopWorkerLocked()
			return nil, rr.err
		}
		var resp map[string]any
		if err := json.Unmarshal(rr.raw, &resp); err != nil {
			return nil, err
		}
		m.resetIdleTimerLocked()
		return resp, nil
	}
}

func (m *Manager) probeRuntime(ctx context.Context, force bool) {
	m.probeMu.Lock()
	if m.probed && !force {
		m.probeMu.Unlock()
		return
	}
	m.probeMu.Unlock()

	if !m.HasWorker() {
		m.probeMu.Lock()
		m.probed = true
		m.hasOnnx = false
		m.lastProbeError = "未检测到 Python 或 svs_worker/tymp_svs_worker.py"
		m.probeMu.Unlock()
		return
	}

	pctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	m.renderMu.Lock()
	resp, err := m.callWorkerLocked(pctx, map[string]any{"cmd": "ping"})
	// Unload immediately after initial ping probe so idle memory stays zero!
	m.stopWorkerLocked()
	m.renderMu.Unlock()

	m.probeMu.Lock()
	defer m.probeMu.Unlock()
	m.probed = true
	if err != nil {
		m.hasOnnx = false
		m.lastProbeError = err.Error()
		return
	}
	m.hasOnnx, _ = resp["onnxruntime"].(bool)
	m.hasPyPinyin, _ = resp["pypinyin"].(bool)
	m.providers = nil
	if rawProv, ok := resp["providers"].([]any); ok {
		for _, p := range rawProv {
			if s, ok := p.(string); ok {
				m.providers = append(m.providers, s)
			}
		}
	}
	if !m.hasOnnx {
		m.lastProbeError = "Python 已就绪，尚缺 onnxruntime（运行 pip install -r svs_worker/requirements.txt 即可开启本地/云端 DiffSinger）"
	} else {
		m.lastProbeError = ""
	}
}

func (m *Manager) Status(ctx context.Context, refresh bool) Status {
	m.probeRuntime(ctx, refresh)
	m.probeMu.Lock()
	hasOnnx := m.hasOnnx
	hasPinyin := m.hasPyPinyin
	provs := append([]string(nil), m.providers...)
	hint := m.lastProbeError
	m.probeMu.Unlock()

	m.renderMu.Lock()
	loaded := m.proc != nil
	m.renderMu.Unlock()

	m.installMu.Lock()
	var progCopy *InstallProgress
	if m.installProgress != nil {
		cp := *m.installProgress
		progCopy = &cp
	}
	m.installMu.Unlock()

	cnt, bytes := m.cache.Stats()
	return Status{
		Available:       m.HasWorker() && hasOnnx,
		WorkerScript:    m.workerScript,
		PythonPath:      m.pythonPath,
		HasOnnxRuntime:  hasOnnx,
		HasPyPinyin:     hasPinyin,
		Providers:       provs,
		WorkerLoaded:    loaded,
		VoicebanksDir:   m.vbDir,
		Voicebanks:      ListVoicebanks(m.vbDir),
		CacheCount:      cnt,
		CacheBytes:      bytes,
		MaxCacheBytes:   m.cache.maxBytes,
		InstallProgress: progCopy,
		RuntimeHint:     hint,
	}
}

func (m *Manager) findInstalledVoicebank(id string) (VoicebankInfo, bool) {
	list := ListVoicebanks(m.vbDir)
	want := strings.TrimSpace(id)
	for _, vb := range list {
		if vb.Installed && (want == "" && vb.Ready || vb.ID == want) {
			return vb, true
		}
	}
	return VoicebankInfo{}, false
}

// RenderPhrase synthesizes a vocal phrase to WAV using the installed DiffSinger voicebank,
// checking the SHA-256 disk cache first and serializing worker calls under renderMu.
func (m *Manager) RenderPhrase(ctx context.Context, req RenderRequest) (wav []byte, cacheHit bool, singer string, err error) {
	if len(req.Notes) == 0 {
		return nil, false, "", errors.New("乐句音符为空")
	}
	if len(req.Notes) > 256 {
		return nil, false, "", errors.New("单次乐句渲染音符数超过 256 上限")
	}
	vb, ok := m.findInstalledVoicebank(req.VoicebankID)
	if !ok {
		return nil, false, "", fmt.Errorf("未安装 DiffSinger 声库 %q，请先在「歌声合成」面板下载或导入声库", req.VoicebankID)
	}
	if !vb.Ready {
		return nil, false, vb.Name, fmt.Errorf("声库 %s 未就绪：%s", vb.Name, vb.MissingReason)
	}
	lang := strings.TrimSpace(req.Lang)
	if lang == "" {
		lang = "mandarin"
	}
	key := CacheKeyForRequest(vb.ID, lang, req.Notes)
	if hit, ok := m.cache.Get(key); ok {
		return hit, true, vb.Name, nil
	}

	m.renderMu.Lock()
	defer m.renderMu.Unlock()
	// Double-check cache after acquiring concurrency-1 lock
	if hit, ok := m.cache.Get(key); ok {
		return hit, true, vb.Name, nil
	}
	outWav := m.cache.PathForKey(key)
	rctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	resp, err := m.callWorkerLocked(rctx, map[string]any{
		"cmd":          "render_phrase",
		"voicebankDir": vb.InstallDir,
		"outWav":       outWav,
		"lang":         lang,
		"notes":        req.Notes,
	})
	if err != nil {
		return nil, false, vb.Name, err
	}
	if okVal, _ := resp["ok"].(bool); !okVal {
		msg, _ := resp["error"].(string)
		if msg == "" {
			msg = "DiffSinger 渲染失败"
		}
		return nil, false, vb.Name, errors.New(msg)
	}
	b, rerr := os.ReadFile(outWav)
	if rerr != nil {
		return nil, false, vb.Name, rerr
	}
	go m.cache.Prune()
	return b, false, vb.Name, nil
}

// ImportZipFile installs a local OpenUtau DiffSinger `.zip` into `<svsDir>/voicebanks/<id>`.
func (m *Manager) ImportZipFile(name, zipPath string) (VoicebankInfo, error) {
	base := strings.TrimSuffix(filepath.Base(strings.TrimSpace(name)), filepath.Ext(strings.TrimSpace(name)))
	id := SanitizeVoicebankID(base)
	dstDir := filepath.Join(m.vbDir, id)
	if err := ExtractZipSafe(zipPath, dstDir); err != nil {
		return VoicebankInfo{}, err
	}
	dispName := parseCharacterName(dstDir)
	if dispName == "" {
		dispName = base
	}
	if dispName == "" {
		dispName = id
	}
	_ = writeVoicebankMeta(dstDir, localVoicebankMeta{
		ID:          id,
		Name:        dispName,
		Languages:   []string{"mandarin"},
		License:     "用户本地导入的 OpenUtau DiffSinger 声库（请遵循原声库许可协议）",
		Attribution: fmt.Sprintf("Vocals: %s (DiffSinger)", dispName),
		InstalledAt: time.Now().UTC().Format(time.RFC3339),
	})
	vb, _ := m.findInstalledVoicebank(id)
	return vb, nil
}

// StartInstallPreset begins asynchronous download & safe extraction of a curated preset voicebank.
func (m *Manager) StartInstallPreset(presetID string) error {
	var target *VoicebankInfo
	for _, p := range PresetVoicebanks() {
		if p.ID == presetID {
			cp := p
			target = &cp
			break
		}
	}
	if target == nil {
		return fmt.Errorf("未知预置声库: %s", presetID)
	}

	m.installMu.Lock()
	if m.installProgress != nil && (m.installProgress.State == "downloading" || m.installProgress.State == "extracting") {
		m.installMu.Unlock()
		return fmt.Errorf("正在安装声库 %s，请稍候完成", m.installProgress.VoicebankID)
	}
	m.installProgress = &InstallProgress{
		VoicebankID: target.ID,
		State:       "downloading",
		Percent:     0,
		Message:     fmt.Sprintf("正在从 %s 下载 %s…", target.Homepage, target.Name),
	}
	m.installMu.Unlock()

	go func(vb VoicebankInfo) {
		setProg := func(state string, pct int, dl, total int64, msg string) {
			m.installMu.Lock()
			m.installProgress = &InstallProgress{
				VoicebankID: vb.ID,
				State:       state,
				Percent:     pct,
				Downloaded:  dl,
				Total:       total,
				Message:     msg,
			}
			m.installMu.Unlock()
		}

		tmpZip := filepath.Join(m.dataDir, fmt.Sprintf(".dl_%s_%d.zip", vb.ID, time.Now().UnixNano()))
		defer os.Remove(tmpZip)

		client := &http.Client{Timeout: 30 * time.Minute}
		req, err := http.NewRequest(http.MethodGet, vb.DownloadURL, nil)
		if err != nil {
			setProg("error", 0, 0, 0, err.Error())
			return
		}
		req.Header.Set("User-Agent", "TympStudio-SVS/1.5.0")
		resp, err := client.Do(req)
		if err != nil {
			setProg("error", 0, 0, 0, fmt.Sprintf("下载失败（可在网页手动下载压缩包后点击「导入本地 .zip」）：%v", err))
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			setProg("error", 0, 0, 0, fmt.Sprintf("上游返回 HTTP %d（可打开 %s 手动下载 .zip 后本地导入）", resp.StatusCode, vb.Homepage))
			return
		}

		out, err := os.OpenFile(tmpZip, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			setProg("error", 0, 0, 0, err.Error())
			return
		}
		total := resp.ContentLength
		var dl int64
		buf := make([]byte, 64*1024)
		for {
			n, rerr := resp.Body.Read(buf)
			if n > 0 {
				if _, werr := out.Write(buf[:n]); werr != nil {
					_ = out.Close()
					setProg("error", 0, dl, total, werr.Error())
					return
				}
				dl += int64(n)
				pct := 0
				if total > 0 {
					pct = int((dl * 85) / total)
				}
				setProg("downloading", pct, dl, total, fmt.Sprintf("已下载 %.1f MB", float64(dl)/(1024*1024)))
			}
			if rerr == io.EOF {
				break
			}
			if rerr != nil {
				_ = out.Close()
				setProg("error", 0, dl, total, rerr.Error())
				return
			}
		}
		_ = out.Close()

		setProg("extracting", 90, dl, total, "正在安全校验并解压声库…")
		dstDir := filepath.Join(m.vbDir, vb.ID)
		if err := ExtractZipSafe(tmpZip, dstDir); err != nil {
			setProg("error", 0, dl, total, err.Error())
			return
		}
		_ = writeVoicebankMeta(dstDir, localVoicebankMeta{
			ID:          vb.ID,
			Name:        vb.Name,
			Languages:   vb.Languages,
			Homepage:    vb.Homepage,
			License:     vb.License,
			Attribution: vb.Attribution,
			Description: vb.Description,
			InstalledAt: time.Now().UTC().Format(time.RFC3339),
		})
		setProg("done", 100, dl, total, fmt.Sprintf("%s 安装完成", vb.Name))
	}(*target)

	return nil
}

func (m *Manager) DeleteVoicebank(id string) error {
	clean := SanitizeVoicebankID(id)
	if clean == "" || strings.Contains(id, "..") || strings.ContainsAny(id, `/\`) {
		return errors.New("非法声库 ID")
	}
	target := filepath.Join(m.vbDir, clean)
	m.renderMu.Lock()
	m.stopWorkerLocked()
	m.renderMu.Unlock()
	return os.RemoveAll(target)
}

func (m *Manager) ClearCache() error {
	return m.cache.Clear()
}

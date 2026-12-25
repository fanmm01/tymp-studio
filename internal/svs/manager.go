package svs

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	DefaultIdleUnloadTimeout = 120 * time.Second
	MaxPhraseNotes           = 256
	MaxNoteDurSec            = 20.0
	MaxPhraseSpanSec         = 30.0
)

var ErrInvalidRenderRequest = errors.New("invalid SVS render request")

type ExpressionParams struct {
	Breathiness  float64  `json:"breathiness,omitempty"`
	Tension      float64  `json:"tension,omitempty"`
	Gender       float64  `json:"gender,omitempty"`
	Velocity     *float64 `json:"velocity,omitempty"`
	VibratoDepth *float64 `json:"vibratoDepth,omitempty"`
	AutoBreath   *bool    `json:"autoBreath,omitempty"`
}

type PhraseNote struct {
	Midi         int     `json:"midi"`
	StartSec     float64 `json:"startSec"`
	DurSec       float64 `json:"durSec"`
	Lyric        string  `json:"lyric"`
	Ruby         string  `json:"ruby,omitempty"`
	Velocity     int     `json:"velocity,omitempty"`
	IsGliss      bool    `json:"isGliss,omitempty"`
	BreathBefore bool    `json:"breathBefore,omitempty"`
}

type RenderRequest struct {
	VoicebankID string            `json:"voicebankId"`
	Lang        string            `json:"lang"`
	Notes       []PhraseNote      `json:"notes"`
	Expression  *ExpressionParams `json:"expression,omitempty"`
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
	DeploymentScope string           `json:"deploymentScope,omitempty"`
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
	idleGen    uint64
	closed     bool

	bgCtx    context.Context
	bgCancel context.CancelFunc

	probeMu        sync.Mutex
	probed         bool
	hasOnnx        bool
	hasPyPinyin    bool
	providers      []string
	lastProbeError string

	installMu       sync.Mutex
	installProgress *InstallProgress
	installCancel   context.CancelFunc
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
	bgCtx, bgCancel := context.WithCancel(context.Background())
	return &Manager{
		dataDir:      dir,
		vbDir:        vbDir,
		cache:        NewPhraseCache(cacheDir, DefaultMaxCacheBytes),
		pythonPath:   resolvePython(opts.PythonPath, dir),
		workerScript: resolveWorkerScript(opts.WorkerScript),
		idleTimeout:  idle,
		bgCtx:        bgCtx,
		bgCancel:     bgCancel,
	}
}

func (m *Manager) HasWorker() bool {
	return m.pythonPath != "" && m.workerScript != ""
}

func (m *Manager) Close() {
	if m.bgCancel != nil {
		m.bgCancel()
	}
	m.renderMu.Lock()
	m.closed = true
	m.stopWorkerLocked()
	m.renderMu.Unlock()
}

func (m *Manager) stopWorkerLocked() {
	m.idleGen++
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
	m.idleGen++
	gen := m.idleGen
	if m.idleTimer != nil {
		m.idleTimer.Stop()
	}
	m.idleTimer = time.AfterFunc(m.idleTimeout, func() {
		m.renderMu.Lock()
		defer m.renderMu.Unlock()
		if m.idleGen != gen {
			return
		}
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
	hideWindow(cmd)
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
	// Cancel pending idle unload while an active request is running
	m.idleGen++
	if m.idleTimer != nil {
		m.idleTimer.Stop()
		m.idleTimer = nil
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
			m.stopWorkerLocked()
			return nil, fmt.Errorf("SVS worker NDJSON framing error: %w", err)
		}
		if gotID := fmt.Sprint(resp["id"]); gotID != id {
			m.stopWorkerLocked()
			return nil, fmt.Errorf("SVS worker response id mismatch: got %q want %q", gotID, id)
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
	wasRunning := m.proc != nil
	resp, err := m.callWorkerLocked(pctx, map[string]any{"cmd": "ping"})
	// Unload immediately only if probeRuntime itself spawned the worker (never kill an active warm worker!)
	if !wasRunning {
		m.stopWorkerLocked()
	}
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

func ValidateRenderRequest(req RenderRequest) error {
	if len(req.Notes) == 0 {
		return fmt.Errorf("%w: 乐句音符为空", ErrInvalidRenderRequest)
	}
	if len(req.Notes) > MaxPhraseNotes {
		return fmt.Errorf("%w: 单次乐句渲染音符数超过 %d 上限", ErrInvalidRenderRequest, MaxPhraseNotes)
	}
	minStart := math.Inf(1)
	maxEnd := math.Inf(-1)
	for i, n := range req.Notes {
		if n.Midi < 0 || n.Midi > 127 {
			return fmt.Errorf("%w: 音符 #%d MIDI 音高 %d 超出 [0, 127]", ErrInvalidRenderRequest, i, n.Midi)
		}
		if math.IsNaN(n.StartSec) || math.IsInf(n.StartSec, 0) || n.StartSec < 0 {
			return fmt.Errorf("%w: 音符 #%d 起始时间非法", ErrInvalidRenderRequest, i)
		}
		if math.IsNaN(n.DurSec) || math.IsInf(n.DurSec, 0) || n.DurSec <= 0 || n.DurSec > MaxNoteDurSec {
			return fmt.Errorf("%w: 音符 #%d 时值 %.2fs 超出 (0, %.0fs] 范围", ErrInvalidRenderRequest, i, n.DurSec, MaxNoteDurSec)
		}
		if n.StartSec < minStart {
			minStart = n.StartSec
		}
		if end := n.StartSec + n.DurSec; end > maxEnd {
			maxEnd = end
		}
	}
	if maxEnd-minStart > MaxPhraseSpanSec {
		return fmt.Errorf("%w: 单次乐句跨度 %.1fs 超过 %.0fs 安全上限", ErrInvalidRenderRequest, maxEnd-minStart, MaxPhraseSpanSec)
	}
	return nil
}

// RenderPhrase synthesizes a vocal phrase to WAV using the installed DiffSinger voicebank,
// checking the SHA-256 disk cache first and serializing worker calls under renderMu.
func (m *Manager) RenderPhrase(ctx context.Context, req RenderRequest) (wav []byte, cacheHit bool, singer string, err error) {
	if err := ValidateRenderRequest(req); err != nil {
		return nil, false, "", err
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
		lang = "auto"
	}
	vbStamp := fmt.Sprintf("%s|%d", vb.InstalledAt, vb.SizeBytes)
	key := CacheKeyForRequestWithExpr(vb.ID, vbStamp, lang, req.Notes, req.Expression)
	if hit, ok := m.cache.Get(key); ok {
		return hit, true, vb.Name, nil
	}

	m.renderMu.Lock()
	defer m.renderMu.Unlock()
	// Re-verify voicebank exists after acquiring renderMu (prevents delete/upgrade race)
	vb, ok = m.findInstalledVoicebank(vb.ID)
	if !ok || !vb.Ready {
		return nil, false, "", fmt.Errorf("声库 %q 当前不可用或已被移除", req.VoicebankID)
	}
	vbStamp = fmt.Sprintf("%s|%d", vb.InstalledAt, vb.SizeBytes)
	key = CacheKeyForRequestWithExpr(vb.ID, vbStamp, lang, req.Notes, req.Expression)
	if hit, ok := m.cache.Get(key); ok {
		return hit, true, vb.Name, nil
	}
	outWav := m.cache.PathForKey(key)
	rctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	payload := map[string]any{
		"cmd":          "render_phrase",
		"voicebankDir": vb.InstallDir,
		"outWav":       outWav,
		"lang":         lang,
		"notes":        req.Notes,
	}
	if req.Expression != nil {
		payload["expression"] = req.Expression
	}
	resp, err := m.callWorkerLocked(rctx, payload)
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
	b, ok := m.cache.Get(key)
	if !ok {
		return nil, false, vb.Name, errors.New("渲染产物读取失败（可能已被并发清理）")
	}
	go m.cache.Prune()
	return b, false, vb.Name, nil
}

// ImportZipFile installs a local OpenUtau DiffSinger `.zip` into `<svsDir>/voicebanks/<id>`.
func (m *Manager) ImportZipFile(name, zipPath string) (VoicebankInfo, error) {
	base := strings.TrimSuffix(filepath.Base(strings.TrimSpace(name)), filepath.Ext(strings.TrimSpace(name)))
	id := SanitizeVoicebankID(base)
	dstDir := filepath.Join(m.vbDir, id)
	m.renderMu.Lock()
	m.stopWorkerLocked()
	err := ExtractZipSafe(zipPath, dstDir)
	m.renderMu.Unlock()
	if err != nil {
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
		InstalledAt: time.Now().UTC().Format(time.RFC3339Nano),
	})
	vb, _ := m.findInstalledVoicebank(id)
	return vb, nil
}

func (m *Manager) UnloadWorker() {
	m.renderMu.Lock()
	m.stopWorkerLocked()
	m.renderMu.Unlock()
}

func (m *Manager) CancelInstall() bool {
	m.installMu.Lock()
	cancel := m.installCancel
	if m.installProgress != nil && (m.installProgress.State == "downloading" || m.installProgress.State == "extracting") {
		m.installProgress = &InstallProgress{
			VoicebankID: m.installProgress.VoicebankID,
			State:       "idle",
			Percent:     0,
			Message:     "已取消下载",
		}
	}
	m.installMu.Unlock()
	if cancel != nil {
		cancel()
		return true
	}
	return false
}

func isAllowedVoicebankURL(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "https" {
		return true
	}
	if scheme == "http" {
		host := strings.ToLower(u.Hostname())
		if host == "localhost" || host == "127.0.0.1" || host == "10.0.2.2" || host == "154.8.155.71" {
			return true
		}
		if ip := net.ParseIP(host); ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
			return true
		}
	}
	return false
}

// StartInstallPreset begins asynchronous download (with mirror fallback) & safe extraction of a curated preset voicebank.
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
	urls := make([]string, 0, 1+len(target.MirrorURLs))
	if strings.TrimSpace(target.DownloadURL) != "" {
		urls = append(urls, strings.TrimSpace(target.DownloadURL))
	}
	for _, mu := range target.MirrorURLs {
		if strings.TrimSpace(mu) != "" {
			urls = append(urls, strings.TrimSpace(mu))
		}
	}
	return m.startDownloadAndInstall(*target, urls)
}

// StartInstallFromURL begins asynchronous download & safe extraction of a custom OpenUtau DiffSinger .zip URL.
func (m *Manager) StartInstallFromURL(rawURL, customName string) (string, error) {
	uStr := strings.TrimSpace(rawURL)
	if !isAllowedVoicebankURL(uStr) {
		return "", errors.New("请输入合法的 HTTPS 声库 .zip 下载链接（或局域网 HTTP 链接）")
	}
	guess := strings.TrimSpace(customName)
	if guess == "" {
		if parsed, err := url.Parse(uStr); err == nil {
			guess = strings.TrimSuffix(filepath.Base(parsed.Path), filepath.Ext(parsed.Path))
		}
	}
	id := SanitizeVoicebankID(guess)
	disp := guess
	if disp == "" {
		disp = id
	}
	vb := VoicebankInfo{
		ID:          id,
		Name:        disp,
		Languages:   []string{"mandarin"},
		License:     "用户通过链接部署的 OpenUtau DiffSinger 声库（请遵循原声库许可协议）",
		Attribution: fmt.Sprintf("Vocals: %s (DiffSinger)", disp),
		Preset:      false,
	}
	if err := m.startDownloadAndInstall(vb, []string{uStr}); err != nil {
		return "", err
	}
	return id, nil
}

func (m *Manager) startDownloadAndInstall(target VoicebankInfo, urls []string) error {
	if len(urls) == 0 {
		return errors.New("缺少声库下载地址")
	}
	m.installMu.Lock()
	if m.installProgress != nil && (m.installProgress.State == "downloading" || m.installProgress.State == "extracting") {
		m.installMu.Unlock()
		return fmt.Errorf("正在安装声库 %s，请稍候完成或先取消", m.installProgress.VoicebankID)
	}
	dlCtx, dlCancel := context.WithTimeout(m.bgCtx, 30*time.Minute)
	m.installCancel = dlCancel
	m.installProgress = &InstallProgress{
		VoicebankID: target.ID,
		State:       "downloading",
		Percent:     0,
		Message:     fmt.Sprintf("准备下载 %s…", target.Name),
	}
	m.installMu.Unlock()

	go func(vb VoicebankInfo, candURLs []string, ctx context.Context, cancel context.CancelFunc) {
		defer func() {
			cancel()
			m.installMu.Lock()
			m.installCancel = nil
			m.installMu.Unlock()
		}()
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

		var dlBytes, totalBytes int64
		var lastErr error
		downloadedOK := false
		client := &http.Client{}
		for ui, uStr := range candURLs {
			if ctx.Err() != nil {
				setProg("idle", 0, 0, 0, "已取消下载")
				return
			}
			if ui == 0 {
				setProg("downloading", 0, 0, 0, fmt.Sprintf("正在连接下载源下载 %s…", vb.Name))
			} else {
				setProg("downloading", 0, 0, 0, fmt.Sprintf("主源不可达，正在切换镜像下载 %s…", vb.Name))
			}
			dl, tot, err := downloadZipOnce(ctx, client, uStr, tmpZip, func(pct int, got, total int64, msg string) {
				setProg("downloading", pct, got, total, msg)
			})
			if err == nil {
				dlBytes, totalBytes = dl, tot
				downloadedOK = true
				break
			}
			if ctx.Err() != nil {
				setProg("idle", 0, 0, 0, "已取消下载")
				return
			}
			lastErr = err
			_ = os.Remove(tmpZip)
		}
		if !downloadedOK {
			hint := fmt.Sprintf("下载失败（可在网页手动下载 .zip 后点击「导入本地 .zip」）：%v", lastErr)
			setProg("error", 0, 0, 0, hint)
			return
		}

		setProg("extracting", 90, dlBytes, totalBytes, "正在安全校验并解压声库…")
		dstDir := filepath.Join(m.vbDir, vb.ID)
		m.renderMu.Lock()
		m.stopWorkerLocked()
		extErr := ExtractZipSafe(tmpZip, dstDir)
		m.renderMu.Unlock()
		if extErr != nil {
			setProg("error", 0, dlBytes, totalBytes, extErr.Error())
			return
		}
		if !vb.Preset {
			if parsed := parseCharacterName(dstDir); parsed != "" {
				vb.Name = parsed
				vb.Attribution = fmt.Sprintf("Vocals: %s (DiffSinger)", parsed)
			}
		}
		_ = writeVoicebankMeta(dstDir, localVoicebankMeta{
			ID:          vb.ID,
			Name:        vb.Name,
			Languages:   vb.Languages,
			Homepage:    vb.Homepage,
			License:     vb.License,
			Attribution: vb.Attribution,
			Description: vb.Description,
			InstalledAt: time.Now().UTC().Format(time.RFC3339Nano),
		})
		_ = m.cache.Clear()
		setProg("done", 100, dlBytes, totalBytes, fmt.Sprintf("%s 安装完成（可完全离线试唱）", vb.Name))
	}(target, urls, dlCtx, dlCancel)

	return nil
}

func downloadZipOnce(
	ctx context.Context,
	client *http.Client,
	rawURL string,
	dstPath string,
	onProg func(pct int, dl, total int64, msg string),
) (int64, int64, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, 0, err
	}
	req.Header.Set("User-Agent", "TympStudio-SVS/1.6.0")
	resp, err := client.Do(req)
	if err != nil {
		return 0, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, 0, fmt.Errorf("上游返回 HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > MaxZipExtractBytes {
		return 0, resp.ContentLength, errors.New("声库压缩包体积超过 1.6 GiB 安全上限")
	}
	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return 0, 0, err
	}
	defer out.Close()
	total := resp.ContentLength
	var dl int64
	var hdr [4]byte
	hdrGot := 0
	buf := make([]byte, 64*1024)
	limBody := io.LimitReader(resp.Body, MaxZipExtractBytes+1)
	for {
		n, rerr := limBody.Read(buf)
		if n > 0 {
			if hdrGot < 4 {
				take := 4 - hdrGot
				if n < take {
					take = n
				}
				copy(hdr[hdrGot:], buf[:take])
				hdrGot += take
				if hdrGot == 4 {
					isZip := hdr[0] == 'P' && hdr[1] == 'K' && (hdr[2] == 3 || hdr[2] == 5) && (hdr[3] == 4 || hdr[3] == 6)
					if !isZip {
						return dl, total, errors.New("下载内容不是有效的 .zip 声库文件")
					}
				}
			}
			if dl+int64(n) > MaxZipExtractBytes {
				return dl, total, errors.New("声库下载体积超过 1.6 GiB 安全上限")
			}
			if _, werr := out.Write(buf[:n]); werr != nil {
				return dl, total, werr
			}
			dl += int64(n)
			if onProg != nil {
				pct := 0
				if total > 0 {
					pct = int((dl * 85) / total)
				}
				onProg(pct, dl, total, fmt.Sprintf("已下载 %.1f MB", float64(dl)/(1024*1024)))
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return dl, total, rerr
		}
	}
	if dl < 22 {
		return dl, total, errors.New("下载的声库压缩包不完整")
	}
	return dl, total, nil
}

func (m *Manager) DeleteVoicebank(id string) error {
	clean := SanitizeVoicebankID(id)
	if clean == "" || strings.Contains(id, "..") || strings.ContainsAny(id, `/\`) {
		return errors.New("非法声库 ID")
	}
	target := filepath.Join(m.vbDir, clean)
	m.renderMu.Lock()
	m.stopWorkerLocked()
	err := os.RemoveAll(target)
	m.renderMu.Unlock()
	_ = m.cache.Clear()
	return err
}

func (m *Manager) ClearCache() error {
	return m.cache.Clear()
}

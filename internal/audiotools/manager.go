package audiotools

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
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
	MinWavSampleRate         = 8000
	MaxWavSampleRate         = 192000
	MaxWavDurationSec        = 1200.0 // 20 minutes ceiling
)

// ErrInvalidInput marks client validation errors (mapped to HTTP 400).
var ErrInvalidInput = errors.New("invalid audio input")

type InstallProgress struct {
	ModelID    string `json:"modelId"`
	State      string `json:"state"` // idle | downloading | done | error
	Percent    int    `json:"percent"`
	Downloaded int64  `json:"downloadedBytes"`
	Total      int64  `json:"totalBytes"`
	Message    string `json:"message,omitempty"`
}

type Status struct {
	Available       bool             `json:"available"`
	WorkerScript    string           `json:"workerScript,omitempty"`
	PythonPath      string           `json:"pythonPath,omitempty"`
	HasOnnxRuntime  bool             `json:"hasOnnxRuntime"`
	HasNumpy        bool             `json:"hasNumpy"`
	HasScipy        bool             `json:"hasScipy"`
	HasSoundfile    bool             `json:"hasSoundfile"`
	Providers       []string         `json:"providers,omitempty"`
	WorkerLoaded    bool             `json:"workerLoaded"`
	ModelsDir       string           `json:"modelsDir,omitempty"`
	Models          []ModelInfo      `json:"models"`
	InstallProgress *InstallProgress `json:"installProgress,omitempty"`
	RuntimeHint     string           `json:"runtimeHint,omitempty"`
}

type Options struct {
	DataDir      string
	PythonPath   string
	WorkerScript string
	IdleTimeout  time.Duration
}

type SeparateRequest struct {
	Mode          string // vocal | karaoke | vocal_harmony | instrumental | custom
	CustomModelID string
}

type StemMeta struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	File  string `json:"file"`
}

type SeparateResult struct {
	ZipBytes    []byte
	Stems       []StemMeta
	SampleRate  int
	DurationSec float64
}

type TranscribedNote struct {
	StartSec   float64 `json:"startSec"`
	EndSec     float64 `json:"endSec"`
	Midi       int     `json:"midi"`
	Confidence float64 `json:"confidence"`
}

type TranscribeResult struct {
	Notes       []TranscribedNote `json:"notes"`
	DurationSec float64           `json:"durationSec"`
}

// workerProc holds immutable handles for one active Python stdio worker process so
// I/O goroutines never race with Manager process replacement / reaping.
type workerProc struct {
	cmd        *exec.Cmd
	stdin      io.WriteCloser
	stdoutPipe io.ReadCloser
	stdout     *bufio.Reader
	mu         sync.Mutex
	killed     bool
}

func (w *workerProc) terminate() {
	if w == nil {
		return
	}
	w.mu.Lock()
	already := w.killed
	w.killed = true
	w.mu.Unlock()
	if already {
		return
	}
	if w.stdin != nil {
		_ = w.stdin.Close()
	}
	if w.cmd != nil && w.cmd.Process != nil {
		_ = w.cmd.Process.Kill()
	}
}

func (w *workerProc) reap(ioDone <-chan struct{}) {
	if w == nil {
		return
	}
	w.terminate()
	// Wait for any in-flight StdoutPipe reader to observe EOF before calling cmd.Wait()
	// (strictly satisfies Go os/exec.Cmd.StdoutPipe contract under -race!).
	if ioDone != nil {
		select {
		case <-ioDone:
		case <-time.After(2 * time.Second):
		}
	}
	if w.stdoutPipe != nil {
		_ = w.stdoutPipe.Close()
	}
	if w.cmd != nil {
		_ = w.cmd.Wait()
	}
}

type Manager struct {
	dataDir      string
	modelsDir    string
	pythonPath   string
	workerScript string
	idleTimeout  time.Duration

	// Context-selectable concurrency-1 operation semaphore (aborts queued waiters immediately on ctx cancel)
	opSem chan struct{}

	// Short-lived lock protecting active worker pointer & lifecycle (never held across slow inference!)
	procMu    sync.Mutex
	worker    *workerProc
	reqSeq    int
	idleTimer *time.Timer
	idleGen   uint64
	closed    bool

	bgCtx    context.Context
	bgCancel context.CancelFunc

	probeMu        sync.Mutex
	probed         bool
	hasOnnx        bool
	hasNumpy       bool
	hasScipy       bool
	hasSoundfile   bool
	providers      []string
	lastProbeError string

	installMu       sync.Mutex
	installGen      uint64
	installProgress *InstallProgress
	installCancel   context.CancelFunc
}

func defaultAudioToolsDataDir() string {
	if cfg, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfg) != "" {
		return filepath.Join(cfg, "tymp-studio", "audiotools")
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, ".tymp-studio", "audiotools")
	}
	return filepath.Join(os.TempDir(), "tymp-studio-audiotools")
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
			filepath.Join(wd, "audio_worker", "tymp_audio_worker.py"),
			filepath.Join(wd, "..", "audio_worker", "tymp_audio_worker.py"),
			filepath.Join(wd, "..", "..", "audio_worker", "tymp_audio_worker.py"),
		)
	}
	if exe, err := os.Executable(); err == nil {
		ed := filepath.Dir(exe)
		cands = append(cands,
			filepath.Join(ed, "audio_worker", "tymp_audio_worker.py"),
			filepath.Join(ed, "..", "audio_worker", "tymp_audio_worker.py"),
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
		dir = defaultAudioToolsDataDir()
	}
	modelsDir := filepath.Join(dir, "models")
	_ = os.MkdirAll(modelsDir, 0o755)
	idle := opts.IdleTimeout
	if idle <= 0 {
		idle = DefaultIdleUnloadTimeout
	}
	bgCtx, bgCancel := context.WithCancel(context.Background())
	return &Manager{
		dataDir:      dir,
		modelsDir:    modelsDir,
		pythonPath:   resolvePython(opts.PythonPath, dir),
		workerScript: resolveWorkerScript(opts.WorkerScript),
		idleTimeout:  idle,
		opSem:        make(chan struct{}, 1),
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
	m.CancelInstall()
	// Terminate active worker immediately (never blocked 180s by an in-flight inference!)
	m.procMu.Lock()
	m.closed = true
	w := m.detachWorkerLocked()
	m.procMu.Unlock()
	if w != nil {
		w.terminate()
	}
	// Acquire opSem briefly to ensure any active callWorker has finished reaping
	select {
	case m.opSem <- struct{}{}:
		<-m.opSem
	case <-time.After(3 * time.Second):
	}
	if w != nil {
		w.reap(nil)
	}
}

func (m *Manager) UnloadWorker() {
	m.procMu.Lock()
	w := m.detachWorkerLocked()
	m.procMu.Unlock()
	if w != nil {
		w.terminate()
		// Wait briefly for in-flight inference to exit cleanly before reaping
		select {
		case m.opSem <- struct{}{}:
			<-m.opSem
		case <-time.After(2 * time.Second):
		}
		w.reap(nil)
	}
}

func (m *Manager) detachWorkerLocked() *workerProc {
	m.idleGen++
	if m.idleTimer != nil {
		m.idleTimer.Stop()
		m.idleTimer = nil
	}
	w := m.worker
	m.worker = nil
	return w
}

func (m *Manager) resetIdleTimerLocked() {
	m.idleGen++
	gen := m.idleGen
	if m.idleTimer != nil {
		m.idleTimer.Stop()
	}
	m.idleTimer = time.AfterFunc(m.idleTimeout, func() {
		m.procMu.Lock()
		if m.idleGen != gen {
			m.procMu.Unlock()
			return
		}
		w := m.detachWorkerLocked()
		m.procMu.Unlock()
		if w != nil {
			w.reap(nil)
		}
	})
}

func (m *Manager) ensureWorkerLocked() (*workerProc, error) {
	if m.closed {
		return nil, errors.New("audiotools manager closed")
	}
	if m.worker != nil {
		return m.worker, nil
	}
	if !m.HasWorker() {
		return nil, errors.New("未找到 Python 或 audio_worker/tymp_audio_worker.py，请先安装 Python 与 onnxruntime")
	}
	cmd := exec.Command(m.pythonPath, "-u", m.workerScript)
	// Force UTF-8 stdio so Windows cp936/gbk locale never corrupts non-ASCII paths
	cmd.Env = append(os.Environ(), "PYTHONUTF8=1", "PYTHONIOENCODING=utf-8")
	hideWindow(cmd)
	inPipe, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	outPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = inPipe.Close()
		return nil, err
	}
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		_ = inPipe.Close()
		_ = outPipe.Close()
		return nil, err
	}
	wp := &workerProc{
		cmd:        cmd,
		stdin:      inPipe,
		stdoutPipe: outPipe,
		stdout:     bufio.NewReaderSize(outPipe, 256*1024),
	}
	m.worker = wp
	m.resetIdleTimerLocked()
	return wp, nil
}

func (m *Manager) acquireOp(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case m.opSem <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-m.opSem
			return err
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-m.bgCtx.Done():
		return errors.New("audiotools manager closed")
	}
}

func (m *Manager) releaseOp() {
	<-m.opSem
}

func (m *Manager) callWorker(ctx context.Context, payload map[string]any) (map[string]any, error) {
	if err := m.acquireOp(ctx); err != nil {
		return nil, err
	}
	defer m.releaseOp()

	m.procMu.Lock()
	if err := ctx.Err(); err != nil {
		m.procMu.Unlock()
		return nil, err
	}
	wp, err := m.ensureWorkerLocked()
	if err != nil {
		m.procMu.Unlock()
		return nil, err
	}
	m.reqSeq++
	reqID := m.reqSeq
	m.procMu.Unlock()

	payload["id"] = reqID
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	b = append(b, '\n')

	type resTuple struct {
		line string
		err  error
	}
	ch := make(chan resTuple, 1)
	ioDone := make(chan struct{})
	go func() {
		defer close(ioDone)
		if _, werr := wp.stdin.Write(b); werr != nil {
			ch <- resTuple{err: werr}
			return
		}
		line, rerr := wp.stdout.ReadString('\n')
		ch <- resTuple{line: line, err: rerr}
	}()

	discardWorker := func() {
		m.procMu.Lock()
		if m.worker == wp {
			m.detachWorkerLocked()
		}
		m.procMu.Unlock()
		wp.reap(ioDone)
	}

	select {
	case <-ctx.Done():
		discardWorker()
		return nil, ctx.Err()
	case r := <-ch:
		<-ioDone
		if r.err != nil {
			discardWorker()
			return nil, fmt.Errorf("ONNX 音频引擎通信中断: %w", r.err)
		}
		m.procMu.Lock()
		if m.worker == wp {
			m.resetIdleTimerLocked()
		}
		m.procMu.Unlock()

		var parsed map[string]any
		if err := json.Unmarshal([]byte(strings.TrimSpace(r.line)), &parsed); err != nil {
			discardWorker()
			return nil, fmt.Errorf("ONNX 音频引擎响应格式异常: %w", err)
		}
		if ok, _ := parsed["ok"].(bool); !ok {
			msg, _ := parsed["error"].(string)
			if msg == "" {
				msg = "ONNX 音频推理失败"
			}
			return nil, errors.New(msg)
		}
		return parsed, nil
	}
}

func (m *Manager) probe(_ context.Context, force bool) {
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
		m.lastProbeError = "未找到 Python 解释器或 audio_worker/tymp_audio_worker.py"
		m.probeMu.Unlock()
		return
	}

	// Decouple one-time runtime probe from individual HTTP client cancellation so an aborted
	// browser fetch can never permanently poison `m.probed = true` with Available=false!
	pctx, cancel := context.WithTimeout(m.bgCtx, 12*time.Second)
	defer cancel()
	resp, err := m.callWorker(pctx, map[string]any{"op": "probe"})

	m.probeMu.Lock()
	defer m.probeMu.Unlock()
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return
		}
		m.probed = true
		m.hasOnnx = false
		m.lastProbeError = err.Error()
		return
	}
	m.probed = true
	m.hasOnnx, _ = resp["hasOnnxRuntime"].(bool)
	m.hasNumpy, _ = resp["hasNumpy"].(bool)
	m.hasScipy, _ = resp["hasScipy"].(bool)
	m.hasSoundfile, _ = resp["hasSoundfile"].(bool)
	m.providers = nil
	if arr, ok := resp["providers"].([]any); ok {
		for _, v := range arr {
			if s, ok := v.(string); ok {
				m.providers = append(m.providers, s)
			}
		}
	}
	m.lastProbeError = ""
}

func (m *Manager) Status(ctx context.Context, refresh bool) Status {
	m.probe(ctx, refresh)
	m.probeMu.Lock()
	hasOnnx := m.hasOnnx
	hasNumpy := m.hasNumpy
	hasScipy := m.hasScipy
	hasSf := m.hasSoundfile
	provs := append([]string(nil), m.providers...)
	probeErr := m.lastProbeError
	m.probeMu.Unlock()

	m.procMu.Lock()
	loaded := m.worker != nil
	m.procMu.Unlock()

	m.installMu.Lock()
	var progCopy *InstallProgress
	if m.installProgress != nil {
		cp := *m.installProgress
		progCopy = &cp
	}
	m.installMu.Unlock()

	avail := m.HasWorker() && hasOnnx && hasNumpy
	hint := ""
	if !avail {
		if probeErr != "" {
			hint = probeErr
		} else if !hasOnnx || !hasNumpy {
			hint = "请安装 Python 依赖：pip install -r audio_worker/requirements.txt（onnxruntime + numpy + scipy）"
		}
	}

	return Status{
		Available:       avail,
		WorkerScript:    m.workerScript,
		PythonPath:      m.pythonPath,
		HasOnnxRuntime:  hasOnnx,
		HasNumpy:        hasNumpy,
		HasScipy:        hasScipy,
		HasSoundfile:    hasSf,
		Providers:       provs,
		WorkerLoaded:    loaded,
		ModelsDir:       m.modelsDir,
		Models:          m.ListModels(),
		InstallProgress: progCopy,
		RuntimeHint:     hint,
	}
}

func newSafeHTTPClient(allowEnvProxy bool) *http.Client {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if allowEnvProxy {
				// Curated preset downloads honor system HTTPS_PROXY (e.g. local proxy) while
				// still enforcing HTTPS scheme & curated hostnames via CheckRedirect.
				return dialer.DialContext(ctx, network, addr)
			}
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			for _, ipAddr := range ips {
				if isForbiddenIP(ipAddr.IP) {
					return nil, fmt.Errorf("拒绝连接到私网或环回地址 %s", ipAddr.IP.String())
				}
			}
			var lastErr error
			for _, ipAddr := range ips {
				conn, derr := dialer.DialContext(ctx, network, net.JoinHostPort(ipAddr.IP.String(), port))
				if derr == nil {
					return conn, nil
				}
				lastErr = derr
			}
			if lastErr == nil {
				lastErr = errors.New("DNS 解析未返回可用地址")
			}
			return nil, lastErr
		},
	}
	if allowEnvProxy {
		tr.Proxy = http.ProxyFromEnvironment
	}
	return &http.Client{
		Transport: tr,
		Timeout:   0,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 8 {
				return errors.New("下载重定向次数过多")
			}
			if _, err := ValidateDownloadURL(req.URL.String()); err != nil {
				return err
			}
			return nil
		},
	}
}

func (m *Manager) setProgressIfGen(gen uint64, p InstallProgress) {
	m.installMu.Lock()
	if m.installGen == gen {
		cp := p
		m.installProgress = &cp
	}
	m.installMu.Unlock()
}

func (m *Manager) CancelInstall() bool {
	m.installMu.Lock()
	cancel := m.installCancel
	m.installCancel = nil
	if cancel != nil {
		m.installGen++
		if m.installProgress != nil && m.installProgress.State == "downloading" {
			m.installProgress.State = "idle"
			m.installProgress.Message = "已取消模型下载"
		}
	}
	m.installMu.Unlock()
	if cancel != nil {
		cancel()
		return true
	}
	return false
}

func (m *Manager) StartInstallPreset(presetID string) error {
	var target *ModelInfo
	for _, p := range PresetModels() {
		if p.ID == presetID {
			cp := p
			target = &cp
			break
		}
	}
	if target == nil {
		return fmt.Errorf("未知预置模型 %q", presetID)
	}
	urls := append([]string{target.DownloadURL}, target.MirrorURLs...)
	return m.startDownload(target.ID, *target, urls, true)
}

func (m *Manager) StartInstallFromURL(rawURL, name, category string) (string, error) {
	u, err := ValidateDownloadURL(rawURL)
	if err != nil {
		return "", err
	}
	base := strings.TrimSuffix(filepath.Base(u.Path), filepath.Ext(u.Path))
	if strings.TrimSpace(name) == "" {
		name = base
	}
	if name == "" {
		name = "custom-onnx"
	}
	id := SanitizeModelID(name)
	if category == "" {
		category = "custom"
	}
	meta := ModelInfo{
		ID:          id,
		Name:        name,
		Category:    category,
		License:     "用户自定义导入 ONNX 模型",
		Description: "自定义 MDX-Net / ONNX 音频模型",
		TargetStem:  "vocals",
	}
	if err := m.startDownload(id, meta, []string{u.String()}, false); err != nil {
		return "", err
	}
	return id, nil
}

func (m *Manager) startDownload(id string, info ModelInfo, urls []string, allowEnvProxy bool) error {
	dstPath, err := m.modelOnnxPath(id)
	if err != nil {
		return err
	}
	for _, raw := range urls {
		if _, err := ValidateDownloadURL(raw); err != nil {
			return err
		}
	}

	m.installMu.Lock()
	if m.installProgress != nil && m.installProgress.State == "downloading" {
		m.installMu.Unlock()
		return errors.New("已有另一个模型正在下载中，请等待完成或先取消")
	}
	m.installGen++
	myGen := m.installGen
	ctx, cancel := context.WithCancel(m.bgCtx)
	m.installCancel = cancel
	m.installProgress = &InstallProgress{
		ModelID: id,
		State:   "downloading",
		Percent: 0,
		Message: "正在连接模型源…",
	}
	m.installMu.Unlock()

	go func() {
		defer func() {
			cancel()
			m.installMu.Lock()
			if m.installGen == myGen {
				m.installCancel = nil
			}
			m.installMu.Unlock()
		}()
		client := newSafeHTTPClient(allowEnvProxy)
		var lastErr error
		for idx, rawURL := range urls {
			if ctx.Err() != nil {
				m.setProgressIfGen(myGen, InstallProgress{ModelID: id, State: "idle", Message: "已取消下载"})
				return
			}
			m.setProgressIfGen(myGen, InstallProgress{
				ModelID: id,
				State:   "downloading",
				Message: fmt.Sprintf("正在下载 (%d/%d)…", idx+1, len(urls)),
			})
			if err := m.downloadOne(ctx, client, myGen, id, rawURL, dstPath); err == nil {
				_ = m.writeMetaFile(info)
				m.setProgressIfGen(myGen, InstallProgress{
					ModelID: id,
					State:   "done",
					Percent: 100,
					Message: "模型安装完成",
				})
				return
			} else {
				lastErr = err
			}
		}
		if ctx.Err() != nil {
			m.setProgressIfGen(myGen, InstallProgress{ModelID: id, State: "idle", Message: "已取消下载"})
			return
		}
		m.setProgressIfGen(myGen, InstallProgress{
			ModelID: id,
			State:   "error",
			Message: fmt.Sprintf("下载失败: %v", lastErr),
		})
	}()
	return nil
}

func (m *Manager) downloadOne(ctx context.Context, client *http.Client, gen uint64, id, rawURL, dstPath string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "TympStudio-AudioTools/1.7")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > MaxModelBytes {
		return fmt.Errorf("模型文件超过 %d MiB 上限", MaxModelBytes>>20)
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	out, err := os.CreateTemp(filepath.Dir(dstPath), SanitizeModelID(id)+".*.part")
	if err != nil {
		return err
	}
	tmpPath := out.Name()
	cleanup := func() {
		_ = out.Close()
		_ = os.Remove(tmpPath)
	}

	buf := make([]byte, 64*1024)
	var written int64
	var headBuf []byte
	lastReport := time.Now()
	total := resp.ContentLength
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if written+int64(n) > MaxModelBytes {
				cleanup()
				return fmt.Errorf("模型文件超过 %d MiB 上限", MaxModelBytes>>20)
			}
			if len(headBuf) < 64 {
				need := 64 - len(headBuf)
				if n < need {
					need = n
				}
				headBuf = append(headBuf, buf[:need]...)
			}
			if _, werr := out.Write(buf[:n]); werr != nil {
				cleanup()
				return werr
			}
			written += int64(n)
			if time.Since(lastReport) >= 200*time.Millisecond {
				pct := 0
				if total > 0 {
					pct = int((written * 100) / total)
					if pct > 99 {
						pct = 99
					}
				}
				m.setProgressIfGen(gen, InstallProgress{
					ModelID:    id,
					State:      "downloading",
					Percent:    pct,
					Downloaded: written,
					Total:      total,
					Message:    fmt.Sprintf("已下载 %.1f MB", float64(written)/(1024*1024)),
				})
				lastReport = time.Now()
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			cleanup()
			return rerr
		}
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if written < 1024 {
		_ = os.Remove(tmpPath)
		return errors.New("下载的文件过小，不是有效的 ONNX 模型")
	}
	headLow := strings.ToLower(strings.TrimSpace(string(headBuf)))
	if strings.HasPrefix(headLow, "<!doctype") || strings.HasPrefix(headLow, "<html") {
		_ = os.Remove(tmpPath)
		return errors.New("下载返回了 HTML 页面而非 ONNX 模型二进制")
	}
	// Release any open ONNX file handle on Windows before atomic overwrite
	m.UnloadWorker()
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func (m *Manager) writeMetaFile(info ModelInfo) error {
	meta := localModelMeta{
		ID:          info.ID,
		Name:        info.Name,
		Category:    info.Category,
		License:     info.License,
		Description: info.Description,
		InstalledAt: time.Now().UTC().Format(time.RFC3339),
		NFft:        info.NFft,
		Hop:         info.Hop,
		DimF:        info.DimF,
		DimT:        info.DimT,
		Compensate:  info.Compensate,
		TargetStem:  info.TargetStem,
	}
	b, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(m.modelMetaPath(info.ID), b, 0o644)
}

func (m *Manager) ImportOnnxFile(origName, category string, r io.Reader) (*ModelInfo, error) {
	base := strings.TrimSuffix(filepath.Base(origName), filepath.Ext(origName))
	id := SanitizeModelID(base)
	dstPath, err := m.modelOnnxPath(id)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return nil, err
	}
	out, err := os.CreateTemp(filepath.Dir(dstPath), id+".*.imp")
	if err != nil {
		return nil, err
	}
	tmpPath := out.Name()
	n, cerr := io.Copy(out, io.LimitReader(r, MaxModelBytes+1))
	closeErr := out.Close()
	if cerr != nil || closeErr != nil || n < 32 || n > MaxModelBytes {
		_ = os.Remove(tmpPath)
		if n > MaxModelBytes {
			return nil, fmt.Errorf("模型超过 %d MiB 上限", MaxModelBytes>>20)
		}
		if cerr != nil {
			return nil, cerr
		}
		return nil, errors.New("上传的 ONNX 文件无效或为空")
	}
	m.UnloadWorker()
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return nil, err
	}
	if category == "" {
		category = "vocal"
	}
	info := ModelInfo{
		ID:          id,
		Name:        base,
		Category:    category,
		License:     "用户本地导入 ONNX 模型",
		Description: "本地导入的 ONNX 音频模型",
		Installed:   true,
		FilePath:    dstPath,
		SizeBytes:   n,
		InstalledAt: time.Now().UTC().Format(time.RFC3339),
		TargetStem:  "vocals",
	}
	_ = m.writeMetaFile(info)
	return &info, nil
}

func (m *Manager) DeleteModel(id string) error {
	p, err := m.modelOnnxPath(id)
	if err != nil {
		return err
	}
	m.UnloadWorker()
	_ = os.Remove(m.modelMetaPath(id))
	if err := os.Remove(p); err != nil {
		if !os.IsNotExist(err) {
			return err
		}
		// Handle mixed-case manually placed .onnx filenames cleanly on case-sensitive Linux filesystems
		entries, _ := os.ReadDir(m.modelsDir)
		wantLow := strings.ToLower(SanitizeModelID(id)) + ".onnx"
		for _, ent := range entries {
			if !ent.IsDir() && strings.ToLower(ent.Name()) == wantLow {
				_ = os.Remove(filepath.Join(m.modelsDir, ent.Name()))
			}
		}
	}
	return nil
}

// validateWavHeader parses RIFF/WAVE fmt and data chunks to reject malformed headers,
// adversarial sample-rate OOM/CPU DoS (e.g. sr=1 or sr=0), and > 20 min uploads early.
func validateWavHeader(b []byte) error {
	if len(b) < 44 || string(b[0:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		return fmt.Errorf("%w: 仅接受标准 PCM/Float WAV 音频流", ErrInvalidInput)
	}
	off := 12
	var foundFmt, foundData bool
	var audioFmt, channels, bitsPerSample uint16
	var sampleRate uint32
	var dataSize uint32
	for off+8 <= len(b) {
		id := string(b[off : off+4])
		sz := binary.LittleEndian.Uint32(b[off+4 : off+8])
		off += 8
		if int(sz) < 0 || off > len(b) {
			break
		}
		avail := len(b) - off
		chunkLen := int(sz)
		if chunkLen > avail {
			chunkLen = avail
		}
		if id == "fmt " && chunkLen >= 16 {
			audioFmt = binary.LittleEndian.Uint16(b[off : off+2])
			channels = binary.LittleEndian.Uint16(b[off+2 : off+4])
			sampleRate = binary.LittleEndian.Uint32(b[off+4 : off+8])
			bitsPerSample = binary.LittleEndian.Uint16(b[off+14 : off+16])
			foundFmt = true
		} else if id == "data" {
			dataSize = uint32(chunkLen)
			foundData = true
			break
		}
		step := int(sz)
		if step&1 == 1 {
			step++
		}
		if step <= 0 {
			break
		}
		off += step
	}
	if !foundFmt || !foundData {
		return fmt.Errorf("%w: WAV 缺少有效的 fmt 或 data 块", ErrInvalidInput)
	}
	if audioFmt != 1 && audioFmt != 3 && audioFmt != 0xFFFE {
		return fmt.Errorf("%w: 不支持的 WAV 编码格式 %d（仅支持 PCM/Float32）", ErrInvalidInput, audioFmt)
	}
	if channels < 1 || channels > 8 {
		return fmt.Errorf("%w: 不支持的声道数 %d", ErrInvalidInput, channels)
	}
	if sampleRate < MinWavSampleRate || sampleRate > MaxWavSampleRate {
		return fmt.Errorf("%w: 不支持的采样率 %d Hz（允许范围 %d-%d Hz）", ErrInvalidInput, sampleRate, MinWavSampleRate, MaxWavSampleRate)
	}
	if bitsPerSample != 8 && bitsPerSample != 16 && bitsPerSample != 24 && bitsPerSample != 32 {
		return fmt.Errorf("%w: 不支持的 WAV 位深 %d-bit", ErrInvalidInput, bitsPerSample)
	}
	frameBytes := uint32(channels) * uint32(bitsPerSample/8)
	if frameBytes == 0 || dataSize < frameBytes {
		return fmt.Errorf("%w: 音频文件为空（0 采样帧）", ErrInvalidInput)
	}
	frames := float64(dataSize) / float64(frameBytes)
	durSec := frames / float64(sampleRate)
	if durSec > MaxWavDurationSec {
		return fmt.Errorf("%w: 音频时长 %.1f 秒超过 %d 分钟上限", ErrInvalidInput, durSec, int(MaxWavDurationSec/60))
	}
	return nil
}

func modelToWorkerCfg(m ModelInfo) map[string]any {
	return map[string]any{
		"path":       m.FilePath,
		"nFft":       m.NFft,
		"hop":        m.Hop,
		"dimF":       m.DimF,
		"dimT":       m.DimT,
		"compensate": m.Compensate,
		"targetStem": m.TargetStem,
	}
}

func (m *Manager) Separate(ctx context.Context, wavBytes []byte, req SeparateRequest) (*SeparateResult, error) {
	if int64(len(wavBytes)) > MaxAudioUploadLen {
		return nil, fmt.Errorf("%w: 音频数据超过 %d MiB 上限", ErrInvalidInput, MaxAudioUploadLen>>20)
	}
	if err := validateWavHeader(wavBytes); err != nil {
		return nil, err
	}
	models := m.ListModels()
	findInstalled := func(id, cat string) *ModelInfo {
		if id != "" {
			for i := range models {
				if models[i].ID == id && models[i].Installed {
					return &models[i]
				}
			}
		}
		if cat != "" {
			for i := range models {
				if models[i].Category == cat && models[i].Installed {
					return &models[i]
				}
			}
		}
		return nil
	}

	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "vocal"
	}
	payload := map[string]any{
		"op":   "separate",
		"mode": mode,
	}

	switch mode {
	case "vocal_harmony":
		vm := findInstalled("uvr-mdx-vocal", "vocal")
		km := findInstalled("uvr-mdx-karaoke", "karaoke")
		if vm == nil || km == nil {
			return nil, fmt.Errorf("%w: 主唱+和声三轨分离需要同时安装「Kim Vocal 2」与「UVR MDX-Net Karaoke 2」ONNX 模型", ErrInvalidInput)
		}
		payload["vocalModel"] = modelToWorkerCfg(*vm)
		payload["karaokeModel"] = modelToWorkerCfg(*km)
	case "karaoke":
		km := findInstalled("uvr-mdx-karaoke", "karaoke")
		if km == nil {
			return nil, fmt.Errorf("%w: 请先安装「UVR MDX-Net Karaoke 2」和声分离 ONNX 模型", ErrInvalidInput)
		}
		payload["karaokeModel"] = modelToWorkerCfg(*km)
	case "instrumental":
		im := findInstalled("uvr-mdx-inst-hq", "instrumental")
		if im == nil {
			im = findInstalled("uvr-mdx-vocal", "vocal")
		}
		if im == nil {
			return nil, fmt.Errorf("%w: 请先安装人声或伴奏分离 ONNX 模型", ErrInvalidInput)
		}
		if im.Category == "instrumental" {
			payload["instModel"] = modelToWorkerCfg(*im)
		} else {
			payload["mode"] = "vocal"
			payload["vocalModel"] = modelToWorkerCfg(*im)
		}
	case "custom":
		cm := findInstalled(req.CustomModelID, "")
		if cm == nil {
			return nil, fmt.Errorf("%w: 未找到已安装的模型 %q", ErrInvalidInput, req.CustomModelID)
		}
		payload["mode"] = "vocal"
		payload["vocalModel"] = modelToWorkerCfg(*cm)
	default:
		vm := findInstalled("uvr-mdx-vocal", "vocal")
		if vm == nil {
			vm = findInstalled("", "custom")
		}
		if vm == nil {
			return nil, fmt.Errorf("%w: 请先安装「Kim Vocal 2」主唱分离 ONNX 模型", ErrInvalidInput)
		}
		payload["mode"] = "vocal"
		payload["vocalModel"] = modelToWorkerCfg(*vm)
	}

	tmpDir, err := os.MkdirTemp("", "tymp-sep-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	inWav := filepath.Join(tmpDir, "input.wav")
	outDir := filepath.Join(tmpDir, "stems")
	if err := os.WriteFile(inWav, wavBytes, 0o600); err != nil {
		return nil, err
	}
	payload["inputWav"] = inWav
	payload["outputDir"] = outDir

	resp, err := m.callWorker(ctx, payload)
	if err != nil {
		return nil, err
	}

	var stems []StemMeta
	if rawArr, ok := resp["stems"].([]any); ok {
		for _, item := range rawArr {
			mp, ok := item.(map[string]any)
			if !ok {
				continue
			}
			id, _ := mp["id"].(string)
			lbl, _ := mp["label"].(string)
			fn, _ := mp["file"].(string)
			fn = filepath.Base(fn)
			if id != "" && fn != "" && fn != "." && fn != ".." {
				stems = append(stems, StemMeta{ID: id, Label: lbl, File: fn})
			}
		}
	}
	if len(stems) == 0 {
		return nil, errors.New("ONNX 分轨未生成有效音轨")
	}

	sr := 44100
	if v, ok := resp["sampleRate"].(float64); ok && v > 0 {
		sr = int(v)
	}
	dur, _ := resp["durationSec"].(float64)

	var zbuf bytes.Buffer
	zw := zip.NewWriter(&zbuf)
	manifestBytes, _ := json.Marshal(map[string]any{
		"stems":       stems,
		"sampleRate":  sr,
		"durationSec": dur,
	})
	if mw, err := zw.CreateHeader(&zip.FileHeader{Name: "manifest.json", Method: zip.Store}); err == nil {
		_, _ = mw.Write(manifestBytes)
	}
	for _, st := range stems {
		sf, err := os.Open(filepath.Join(outDir, st.File))
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		// Use zip.Store for uncompressed PCM WAV to avoid wasting CPU/RAM on DEFLATE
		fw, err := zw.CreateHeader(&zip.FileHeader{Name: st.File, Method: zip.Store})
		if err != nil {
			_ = sf.Close()
			_ = zw.Close()
			return nil, err
		}
		_, cerr := io.Copy(fw, sf)
		_ = sf.Close()
		if cerr != nil {
			_ = zw.Close()
			return nil, cerr
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return &SeparateResult{
		ZipBytes:    zbuf.Bytes(),
		Stems:       stems,
		SampleRate:  sr,
		DurationSec: dur,
	}, nil
}

func sanitizeBoundedFloat(v, def, lo, hi float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
		return def
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func (m *Manager) TranscribeBasicPitch(ctx context.Context, wavBytes []byte, onsetThresh, frameThresh, minNoteMs float64) (*TranscribeResult, error) {
	if int64(len(wavBytes)) > MaxAudioUploadLen {
		return nil, fmt.Errorf("%w: 音频数据超过 %d MiB 上限", ErrInvalidInput, MaxAudioUploadLen>>20)
	}
	if err := validateWavHeader(wavBytes); err != nil {
		return nil, err
	}
	var bpModel *ModelInfo
	for _, mod := range m.ListModels() {
		if (mod.ID == "basic-pitch-onnx" || mod.Category == "transcribe") && mod.Installed {
			cp := mod
			bpModel = &cp
			break
		}
	}
	if bpModel == nil {
		return nil, fmt.Errorf("%w: 请先安装「Basic Pitch ONNX」神经转谱模型", ErrInvalidInput)
	}
	tmpDir, err := os.MkdirTemp("", "tymp-bp-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)
	inWav := filepath.Join(tmpDir, "input.wav")
	if err := os.WriteFile(inWav, wavBytes, 0o600); err != nil {
		return nil, err
	}
	onsetThresh = sanitizeBoundedFloat(onsetThresh, 0.5, 0.05, 0.99)
	frameThresh = sanitizeBoundedFloat(frameThresh, 0.3, 0.05, 0.99)
	minNoteMs = sanitizeBoundedFloat(minNoteMs, 65, 20, 1000)

	resp, err := m.callWorker(ctx, map[string]any{
		"op":          "transcribe_basic_pitch",
		"inputWav":    inWav,
		"modelPath":   bpModel.FilePath,
		"onsetThresh": onsetThresh,
		"frameThresh": frameThresh,
		"minNoteMs":   minNoteMs,
	})
	if err != nil {
		return nil, err
	}

	rawJSON, _ := json.Marshal(resp)
	var out TranscribeResult
	if err := json.Unmarshal(rawJSON, &out); err != nil {
		return nil, err
	}
	if out.Notes == nil {
		out.Notes = []TranscribedNote{}
	}
	return &out, nil
}

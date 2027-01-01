// Package desktopupdater implements the Desktop-only CORS-free update checker,
// verified installer downloader, and Windows Setup launcher for Tymp Studio.
// It is wired strictly when app.Options.IsDesktop == true and never exposed on remote servers.
package desktopupdater

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	MaxTextBytes       = 2 << 20   // 2 MiB for Release JSON / SHA256SUMS text
	MaxInstallerBytes  = 300 << 20 // 300 MiB hard cap for Windows installer / ZIP
	MaxRedirectHops    = 8
	progressThrottleMs = 120
)

var (
	safeFileNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	sha256HexRe    = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
)

// ProgressEvent is emitted over Wails/SSE during installer downloads.
type ProgressEvent struct {
	Phase      string `json:"phase"` // idle | connecting | downloading | verifying | ready | error | cancelled
	Downloaded int64  `json:"downloaded"`
	Total      int64  `json:"total"`
	Percent    int    `json:"percent"`
	FileName   string `json:"fileName,omitempty"`
	Version    string `json:"version,omitempty"`
	Resumed    bool   `json:"resumed,omitempty"`
	Error      string `json:"error,omitempty"`
}

// TextResponse mirrors Capacitor TympAppUpdater.fetchText for frontend parity.
type TextResponse struct {
	Status      int    `json:"status"`
	ContentType string `json:"contentType"`
	FinalURL    string `json:"finalUrl"`
	Text        string `json:"text"`
}

// DownloadRequest describes a Desktop installer or portable ZIP download.
type DownloadRequest struct {
	URL            string `json:"url"`
	Version        string `json:"version"`
	FileName       string `json:"fileName,omitempty"`
	ExpectedSHA256 string `json:"expectedSha256,omitempty"`
}

// DownloadResult describes a completed and verified Desktop update file.
type DownloadResult struct {
	Status         string `json:"status"` // ready
	FileName       string `json:"fileName"`
	FilePath       string `json:"filePath"`
	Kind           string `json:"kind"` // installer | portable-zip
	Bytes          int64  `json:"bytes"`
	SHA256         string `json:"sha256"`
	SHA256Verified bool   `json:"sha256Verified"`
	Version        string `json:"version"`
}

// StatusSnapshot reports live Desktop updater state.
type StatusSnapshot struct {
	Platform    string          `json:"platform"`
	Arch        string          `json:"arch"`
	CanInstall  bool            `json:"canInstall"`
	Downloading bool            `json:"downloading"`
	Progress    ProgressEvent   `json:"progress"`
	ReadyFile   *DownloadResult `json:"readyFile,omitempty"`
}

// Manager coordinates CORS-free update metadata fetches, streaming verified downloads
// (foreground or detached background with HTTP Range resume), and Windows installer launch.
type Manager struct {
	updatesDir string
	onProgress func(ProgressEvent)

	// AllowTestHTTP permits loopback httptest.Server URLs strictly inside unit tests.
	AllowTestHTTP bool

	bgCtx    context.Context
	bgCancel context.CancelFunc

	mu          sync.Mutex
	downloading bool
	cancelFn    context.CancelFunc
	progress    ProgressEvent
	lastReady   *DownloadResult
}

const readyMetaFileName = "ready.json"

// DefaultUpdatesDir returns the OS user cache directory for Desktop updates.
func DefaultUpdatesDir() string {
	if base, err := os.UserCacheDir(); err == nil && strings.TrimSpace(base) != "" {
		return filepath.Join(base, "TympStudio", "updates")
	}
	return filepath.Join(os.TempDir(), "TympStudio-updates")
}

// New creates a Desktop updater manager storing verified downloads in updatesDir.
func New(updatesDir string, onProgress func(ProgressEvent)) *Manager {
	if strings.TrimSpace(updatesDir) == "" {
		updatesDir = DefaultUpdatesDir()
	}
	bgCtx, bgCancel := context.WithCancel(context.Background())
	m := &Manager{
		updatesDir: updatesDir,
		onProgress: onProgress,
		bgCtx:      bgCtx,
		bgCancel:   bgCancel,
		progress:   ProgressEvent{Phase: "idle"},
	}
	m.restorePersistedReady()
	return m
}

func (m *Manager) restorePersistedReady() {
	raw, err := os.ReadFile(filepath.Join(m.updatesDir, readyMetaFileName))
	if err != nil || len(raw) == 0 || len(raw) > 64*1024 {
		return
	}
	var saved DownloadResult
	if err := json.Unmarshal(raw, &saved); err != nil {
		return
	}
	if !safeFileNameRe.MatchString(saved.FileName) {
		return
	}
	p, err := m.resolveVerifiedFile(saved.FileName)
	if err != nil {
		return
	}
	fi, err := os.Stat(p)
	if err != nil || !fi.Mode().IsRegular() || (saved.Bytes > 0 && fi.Size() != saved.Bytes) {
		return
	}
	saved.FilePath = p
	saved.Status = "ready"
	m.lastReady = &saved
	m.progress = ProgressEvent{
		Phase:      "ready",
		Downloaded: fi.Size(),
		Total:      fi.Size(),
		Percent:    100,
		FileName:   saved.FileName,
		Version:    saved.Version,
	}
}

func (m *Manager) persistReady(res *DownloadResult) {
	if res == nil {
		return
	}
	data, err := json.MarshalIndent(res, "", "  ")
	if err != nil {
		return
	}
	tmp := filepath.Join(m.updatesDir, ".tmp-ready.json")
	dst := filepath.Join(m.updatesDir, readyMetaFileName)
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return
	}
	_ = os.Remove(dst)
	_ = os.Rename(tmp, dst)
}

// Close cancels any active download cleanly during desktop shutdown.
func (m *Manager) Close() {
	m.Cancel()
	if m.bgCancel != nil {
		m.bgCancel()
	}
}

// Status returns a race-free snapshot of current download progress and ready file.
func (m *Manager) Status() StatusSnapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	var readyCopy *DownloadResult
	if m.lastReady != nil {
		cp := *m.lastReady
		readyCopy = &cp
	}
	return StatusSnapshot{
		Platform:    runtime.GOOS,
		Arch:        runtime.GOARCH,
		CanInstall:  runtime.GOOS == "windows",
		Downloading: m.downloading,
		Progress:    m.progress,
		ReadyFile:   readyCopy,
	}
}

// Cancel aborts an in-flight download if any.
func (m *Manager) Cancel() bool {
	m.mu.Lock()
	cancel := m.cancelFn
	active := m.downloading
	m.mu.Unlock()
	if active && cancel != nil {
		cancel()
		return true
	}
	return false
}

// IsAllowedDefaultServerHTTPReleaseURL permits ONLY the exact emergency fallback IP release endpoint.
func IsAllowedDefaultServerHTTPReleaseURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "http" || u.User != nil {
		return false
	}
	return u.Hostname() == "154.8.155.71" &&
		u.Port() == "27865" &&
		strings.HasPrefix(u.Path, "/api/v1/releases/")
}

// IsAllowedReleaseURL enforces the exact same host allowlist as Android TympAppUpdaterPlugin.java.
func IsAllowedReleaseURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if IsAllowedDefaultServerHTTPReleaseURL(trimmed) {
		return true
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "https" || u.User != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return false
	}
	return host == "xingxu-fz.fun" ||
		strings.HasSuffix(host, ".xingxu-fz.fun") ||
		host == "gitee.com" ||
		strings.HasSuffix(host, ".gitee.com") ||
		strings.HasSuffix(host, ".giteeusercontent.com") ||
		strings.HasSuffix(host, ".gitcdn.gitee.com") ||
		host == "api.github.com" ||
		host == "github.com" ||
		strings.HasSuffix(host, ".github.com") ||
		host == "objects.githubusercontent.com" ||
		host == "release-assets.githubusercontent.com" ||
		strings.HasSuffix(host, ".githubusercontent.com")
}

// IsAllowedOpenExternalURL validates URLs before opening them in the system browser.
func IsAllowedOpenExternalURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if IsAllowedDefaultServerHTTPReleaseURL(trimmed) {
		return true
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
		return false
	}
	return true
}

func isDisallowedRemoteIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
		// CGNAT 100.64.0.0/10 & 0.0.0.0/8
		if v4[0] == 0 || (v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127) {
			return true
		}
	}
	return ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified()
}

func (m *Manager) validateURL(raw string) error {
	if m.AllowTestHTTP {
		u, err := url.Parse(strings.TrimSpace(raw))
		if err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" {
			h := strings.ToLower(u.Hostname())
			if h == "127.0.0.1" || h == "localhost" || h == "::1" {
				return nil
			}
		}
	}
	if !IsAllowedReleaseURL(raw) {
		return errors.New("ERR_UNTRUSTED_URL: URL must use trusted official server, Gitee, or GitHub HTTPS host")
	}
	return nil
}

func (m *Manager) newHTTPClient(timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 12 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   12 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if m.AllowTestHTTP {
				return dialer.DialContext(ctx, network, addr)
			}
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			if host == "154.8.155.71" && port == "27865" {
				return dialer.DialContext(ctx, network, addr)
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			var safeIP string
			for _, ipAddr := range ips {
				if !isDisallowedRemoteIP(ipAddr.IP) {
					safeIP = ipAddr.IP.String()
					break
				}
			}
			if safeIP == "" {
				return nil, errors.New("ERR_UNTRUSTED_URL: resolved address is private or loopback")
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(safeIP, port))
		},
	}
	return &http.Client{
		Transport: tr,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= MaxRedirectHops {
				return errors.New("ERR_UNTRUSTED_REDIRECT: too many redirects")
			}
			prev := via[len(via)-1].URL
			next := req.URL
			// Forbid HTTPS -> HTTP downgrade
			if prev.Scheme == "https" && next.Scheme != "https" {
				return errors.New("ERR_INSECURE_REDIRECT: refused HTTPS to HTTP downgrade")
			}
			if err := m.validateURL(next.String()); err != nil {
				return fmt.Errorf("ERR_UNTRUSTED_REDIRECT: %w", err)
			}
			return nil
		},
	}
}

// FetchText performs a CORS-free GET against an allowlisted release metadata or checksum endpoint.
func (m *Manager) FetchText(ctx context.Context, rawURL string) (*TextResponse, error) {
	if err := m.validateURL(rawURL); err != nil {
		return nil, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, strings.TrimSpace(rawURL), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json, application/json, text/plain;q=0.9")
	req.Header.Set("User-Agent", "TympStudio-DesktopUpdater/1.7")

	client := m.newHTTPClient(15 * time.Second)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxTextBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > MaxTextBytes {
		return nil, errors.New("release metadata exceeds 2 MiB limit")
	}
	return &TextResponse{
		Status:      resp.StatusCode,
		ContentType: resp.Header.Get("Content-Type"),
		FinalURL:    resp.Request.URL.String(),
		Text:        string(body),
	}, nil
}

func sanitizeDownloadFileName(rawName, rawURL, version string) (name string, kind string) {
	candidate := strings.TrimSpace(rawName)
	if candidate == "" {
		if u, err := url.Parse(strings.TrimSpace(rawURL)); err == nil {
			base := filepath.Base(u.Path)
			if base != "" && base != "." && base != "/" {
				candidate = base
			}
		}
	}
	candidate = filepath.Base(strings.ReplaceAll(candidate, "\\", "/"))
	low := strings.ToLower(candidate)
	switch {
	case strings.HasSuffix(low, ".exe"):
		kind = "installer"
	case strings.HasSuffix(low, ".zip"):
		kind = "portable-zip"
	default:
		kind = "installer"
		cleanVer := regexp.MustCompile(`[^A-Za-z0-9._-]`).ReplaceAllString(strings.TrimSpace(version), "_")
		if cleanVer == "" {
			cleanVer = "latest"
		}
		candidate = fmt.Sprintf("tymp-studio-%s-windows-amd64-setup.exe", cleanVer)
	}
	if !safeFileNameRe.MatchString(candidate) {
		cleanVer := regexp.MustCompile(`[^A-Za-z0-9._-]`).ReplaceAllString(strings.TrimSpace(version), "_")
		if cleanVer == "" {
			cleanVer = "latest"
		}
		ext := ".exe"
		if kind == "portable-zip" {
			ext = ".zip"
		}
		candidate = fmt.Sprintf("tymp-studio-%s-update%s", cleanVer, ext)
	}
	return candidate, kind
}

func (m *Manager) setProgress(ev ProgressEvent) {
	m.mu.Lock()
	m.progress = ev
	cb := m.onProgress
	m.mu.Unlock()
	if cb != nil {
		cb(ev)
	}
}

func looksLikeHTML(head []byte, contentType string) bool {
	ct := strings.ToLower(strings.TrimSpace(contentType))
	if strings.Contains(ct, "text/html") || strings.Contains(ct, "application/xhtml") {
		return true
	}
	trim := bytes.ToLower(bytes.TrimSpace(head))
	return bytes.HasPrefix(trim, []byte("<!doctype html")) ||
		bytes.HasPrefix(trim, []byte("<html")) ||
		bytes.HasPrefix(trim, []byte("<!--"))
}

func isMatchingContentRange(header string, expectedStart int64) bool {
	if expectedStart <= 0 {
		return false
	}
	h := strings.ToLower(strings.TrimSpace(header))
	if !strings.HasPrefix(h, "bytes ") {
		return false
	}
	rest := strings.TrimSpace(strings.TrimPrefix(h, "bytes "))
	dash := strings.IndexByte(rest, '-')
	if dash <= 0 {
		return false
	}
	start, err := strconv.ParseInt(strings.TrimSpace(rest[:dash]), 10, 64)
	return err == nil && start == expectedStart
}

func readPartMeta(metaPath string) (metaURL, metaSha, validator string, ok bool) {
	raw, err := os.ReadFile(metaPath)
	if err != nil || len(raw) > 4096 {
		return "", "", "", false
	}
	lines := strings.Split(string(raw), "\n")
	if len(lines) < 3 {
		return "", "", "", false
	}
	return strings.TrimSpace(lines[0]), strings.TrimSpace(lines[1]), strings.TrimSpace(lines[2]), true
}

func writePartMeta(metaPath, rawURL, wantSha, validator string) {
	body := strings.TrimSpace(rawURL) + "\n" + strings.TrimSpace(wantSha) + "\n" + strings.TrimSpace(validator) + "\n"
	_ = os.WriteFile(metaPath, []byte(body), 0o600)
}

// StartBackgroundDownload begins a verified installer/ZIP download in a detached goroutine
// bound to the Manager lifecycle (not an HTTP request context), so closing the update modal
// or switching tabs never interrupts the download.
func (m *Manager) StartBackgroundDownload(req DownloadRequest) (StatusSnapshot, error) {
	if err := m.validateURL(req.URL); err != nil {
		return m.Status(), err
	}
	wantSha := strings.ToLower(strings.TrimSpace(req.ExpectedSHA256))
	if wantSha != "" && !sha256HexRe.MatchString(wantSha) {
		return m.Status(), errors.New("invalid expectedSha256 format")
	}
	fileName, _ := sanitizeDownloadFileName(req.FileName, req.URL, req.Version)
	ver := strings.TrimSpace(req.Version)

	dlCtx, cancel := context.WithCancel(m.bgCtx)
	m.mu.Lock()
	if m.downloading {
		m.mu.Unlock()
		cancel()
		return m.Status(), errors.New("已有更新包正在下载中，请等待或先取消")
	}
	m.downloading = true
	m.cancelFn = cancel
	m.progress = ProgressEvent{Phase: "connecting", Total: -1, Percent: 0, FileName: fileName, Version: ver}
	m.mu.Unlock()

	go func() {
		_, _ = m.downloadLockedAlreadyClaimed(dlCtx, cancel, req, fileName, ver, wantSha)
	}()
	return m.Status(), nil
}

// Download streams a Windows installer (.exe) or portable archive (.zip) into updatesDir,
// supporting HTTP Range/If-Range resume across interruptions, validating magic bytes & SHA-256,
// and atomically committing it for LaunchInstaller.
func (m *Manager) Download(ctx context.Context, req DownloadRequest) (*DownloadResult, error) {
	if err := m.validateURL(req.URL); err != nil {
		return nil, err
	}
	wantSha := strings.ToLower(strings.TrimSpace(req.ExpectedSHA256))
	if wantSha != "" && !sha256HexRe.MatchString(wantSha) {
		return nil, errors.New("invalid expectedSha256 format")
	}

	fileName, _ := sanitizeDownloadFileName(req.FileName, req.URL, req.Version)
	ver := strings.TrimSpace(req.Version)

	dlCtx, cancel := context.WithCancel(ctx)
	m.mu.Lock()
	if m.downloading {
		m.mu.Unlock()
		cancel()
		return nil, errors.New("已有更新包正在下载中，请等待或先取消")
	}
	m.downloading = true
	m.cancelFn = cancel
	m.progress = ProgressEvent{Phase: "connecting", Total: -1, Percent: 0, FileName: fileName, Version: ver}
	m.mu.Unlock()

	return m.downloadLockedAlreadyClaimed(dlCtx, cancel, req, fileName, ver, wantSha)
}

func (m *Manager) downloadLockedAlreadyClaimed(
	dlCtx context.Context,
	cancel context.CancelFunc,
	req DownloadRequest,
	fileName, ver, wantSha string,
) (*DownloadResult, error) {
	_, kind := sanitizeDownloadFileName(fileName, req.URL, ver)
	defer func() {
		cancel()
		m.mu.Lock()
		m.downloading = false
		m.cancelFn = nil
		m.mu.Unlock()
	}()

	m.setProgress(ProgressEvent{Phase: "connecting", Total: -1, Percent: 0, FileName: fileName, Version: ver})

	if err := os.MkdirAll(m.updatesDir, 0o755); err != nil {
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}

	partPath := filepath.Join(m.updatesDir, fileName+".part")
	metaPath := filepath.Join(m.updatesDir, fileName+".part.meta")

	var existingBytes int64
	var savedValidator string
	if fi, err := os.Stat(partPath); err == nil && fi.Mode().IsRegular() && fi.Size() > 0 && fi.Size() < MaxInstallerBytes {
		mURL, mSha, mVal, ok := readPartMeta(metaPath)
		if ok && mURL == strings.TrimSpace(req.URL) && strings.EqualFold(mSha, wantSha) {
			existingBytes = fi.Size()
			savedValidator = mVal
		} else {
			_ = os.Remove(partPath)
			_ = os.Remove(metaPath)
		}
	}

	openReq := func(rangeStart int64, validator string) (*http.Response, error) {
		httpReq, err := http.NewRequestWithContext(dlCtx, http.MethodGet, strings.TrimSpace(req.URL), nil)
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("User-Agent", "TympStudio-DesktopUpdater/1.7")
		if rangeStart > 0 {
			httpReq.Header.Set("Range", fmt.Sprintf("bytes=%d-", rangeStart))
			if validator != "" {
				httpReq.Header.Set("If-Range", validator)
			}
		}
		client := m.newHTTPClient(10 * time.Minute)
		return client.Do(httpReq)
	}

	resp, err := openReq(existingBytes, savedValidator)
	if err != nil {
		if errors.Is(dlCtx.Err(), context.Canceled) {
			m.setProgress(ProgressEvent{Phase: "cancelled", Downloaded: existingBytes, FileName: fileName, Version: ver})
			return nil, errors.New("ERR_CANCELLED: download cancelled")
		}
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}

	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && existingBytes > 0 {
		_ = resp.Body.Close()
		_ = os.Remove(partPath)
		_ = os.Remove(metaPath)
		existingBytes = 0
		resp, err = openReq(0, "")
		if err != nil {
			m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
			return nil, err
		}
	}

	resumed := resp.StatusCode == http.StatusPartialContent && existingBytes > 0 && isMatchingContentRange(resp.Header.Get("Content-Range"), existingBytes)
	if resp.StatusCode == http.StatusPartialContent && !resumed {
		_ = resp.Body.Close()
		_ = os.Remove(partPath)
		_ = os.Remove(metaPath)
		existingBytes = 0
		resp, err = openReq(0, "")
		if err != nil {
			m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
			return nil, err
		}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		err = fmt.Errorf("下载服务器返回 HTTP %d", resp.StatusCode)
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}

	validator := strings.TrimSpace(resp.Header.Get("ETag"))
	if validator == "" {
		validator = strings.TrimSpace(resp.Header.Get("Last-Modified"))
	}
	writePartMeta(metaPath, req.URL, wantSha, validator)

	total := resp.ContentLength
	if resumed && total > 0 {
		total = existingBytes + total
	}
	if total > MaxInstallerBytes {
		err = fmt.Errorf("安装包体积超限 (%d bytes)", total)
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}

	hasher := sha256.New()
	var downloaded int64
	var headBuf []byte

	if resumed {
		prevF, oerr := os.Open(partPath)
		if oerr == nil {
			pbuf := make([]byte, 32*1024)
			for {
				pn, perr := prevF.Read(pbuf)
				if pn > 0 {
					chunk := pbuf[:pn]
					if len(headBuf) < 512 {
						need := 512 - len(headBuf)
						if need > len(chunk) {
							need = len(chunk)
						}
						headBuf = append(headBuf, chunk[:need]...)
					}
					_, _ = hasher.Write(chunk)
					downloaded += int64(pn)
				}
				if perr == io.EOF {
					break
				}
				if perr != nil {
					resumed = false
					break
				}
			}
			_ = prevF.Close()
		} else {
			resumed = false
		}
		if !resumed || downloaded != existingBytes {
			_ = os.Remove(partPath)
			_ = os.Remove(metaPath)
			hasher.Reset()
			headBuf = nil
			downloaded = 0
			resumed = false
			_ = resp.Body.Close()
			resp, err = openReq(0, "")
			if err != nil {
				m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
				return nil, err
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				err = fmt.Errorf("下载服务器返回 HTTP %d", resp.StatusCode)
				m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
				return nil, err
			}
			total = resp.ContentLength
		}
	}

	openFlags := os.O_CREATE | os.O_WRONLY
	if resumed {
		openFlags |= os.O_APPEND
	} else {
		openFlags |= os.O_TRUNC
	}
	f, err := os.OpenFile(partPath, openFlags, 0o600)
	if err != nil {
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}
	// Delete .part on corruption/HTML/SHA mismatch; keep .part on network/cancel error for resume!
	removePartOnExit := false
	defer func() {
		_ = f.Close()
		if removePartOnExit {
			_ = os.Remove(partPath)
			_ = os.Remove(metaPath)
		}
	}()

	buf := make([]byte, 32*1024)
	lastEmit := time.Now()

	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if len(headBuf) < 512 {
				need := 512 - len(headBuf)
				if need > len(chunk) {
					need = len(chunk)
				}
				headBuf = append(headBuf, chunk[:need]...)
				if len(headBuf) >= 16 && looksLikeHTML(headBuf, resp.Header.Get("Content-Type")) {
					removePartOnExit = true
					err = errors.New("ERR_HTML_RESPONSE: download returned HTML page instead of binary package")
					m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
					return nil, err
				}
			}
			downloaded += int64(n)
			if downloaded > MaxInstallerBytes {
				removePartOnExit = true
				err = errors.New("下载体积超过 300 MiB 安全上限")
				m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
				return nil, err
			}
			if _, werr := f.Write(chunk); werr != nil {
				m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: werr.Error()})
				return nil, werr
			}
			_, _ = hasher.Write(chunk)

			if time.Since(lastEmit) >= time.Duration(progressThrottleMs)*time.Millisecond {
				pct := -1
				if total > 0 {
					pct = int((downloaded * 100) / total)
					if pct > 99 {
						pct = 99
					}
				}
				m.setProgress(ProgressEvent{
					Phase:      "downloading",
					Downloaded: downloaded,
					Total:      total,
					Percent:    pct,
					FileName:   fileName,
					Version:    ver,
					Resumed:    resumed,
				})
				lastEmit = time.Now()
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			if errors.Is(dlCtx.Err(), context.Canceled) {
				m.setProgress(ProgressEvent{Phase: "cancelled", Downloaded: downloaded, Total: total, FileName: fileName, Version: ver})
				return nil, errors.New("ERR_CANCELLED: download cancelled")
			}
			m.setProgress(ProgressEvent{Phase: "error", Downloaded: downloaded, Total: total, FileName: fileName, Version: ver, Error: rerr.Error()})
			return nil, rerr
		}
	}

	m.setProgress(ProgressEvent{
		Phase:      "verifying",
		Downloaded: downloaded,
		Total:      total,
		Percent:    99,
		FileName:   fileName,
		Version:    ver,
		Resumed:    resumed,
	})

	if downloaded < 64 || looksLikeHTML(headBuf, resp.Header.Get("Content-Type")) {
		removePartOnExit = true
		err = errors.New("ERR_HTML_RESPONSE: downloaded file is empty or HTML")
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}
	if kind == "installer" && (len(headBuf) < 2 || headBuf[0] != 'M' || headBuf[1] != 'Z') {
		removePartOnExit = true
		err = errors.New("ERR_NOT_INSTALLER: downloaded .exe does not start with valid Windows PE (MZ) header")
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}
	if kind == "portable-zip" && (len(headBuf) < 4 || headBuf[0] != 'P' || headBuf[1] != 'K' || headBuf[2] != 0x03 || headBuf[3] != 0x04) {
		removePartOnExit = true
		err = errors.New("ERR_NOT_ARCHIVE: downloaded .zip does not start with valid ZIP header")
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}

	gotSha := hex.EncodeToString(hasher.Sum(nil))
	verified := false
	if wantSha != "" {
		if subtle.ConstantTimeCompare([]byte(gotSha), []byte(wantSha)) != 1 {
			removePartOnExit = true
			err = fmt.Errorf("ERR_SHA256_MISMATCH: expected %s, got %s", wantSha, gotSha)
			m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
			return nil, err
		}
		verified = true
	}

	if err := f.Sync(); err != nil {
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}
	if err := f.Close(); err != nil {
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}

	dstPath := filepath.Join(m.updatesDir, fileName)
	_ = os.Remove(dstPath)
	if err := os.Rename(partPath, dstPath); err != nil {
		m.setProgress(ProgressEvent{Phase: "error", FileName: fileName, Version: ver, Error: err.Error()})
		return nil, err
	}
	_ = os.Remove(metaPath)
	m.pruneOldFiles(fileName)

	res := &DownloadResult{
		Status:         "ready",
		FileName:       fileName,
		FilePath:       dstPath,
		Kind:           kind,
		Bytes:          downloaded,
		SHA256:         gotSha,
		SHA256Verified: verified,
		Version:        ver,
	}
	m.persistReady(res)
	m.mu.Lock()
	m.lastReady = res
	m.progress = ProgressEvent{
		Phase:      "ready",
		Downloaded: downloaded,
		Total:      downloaded,
		Percent:    100,
		FileName:   fileName,
		Version:    ver,
		Resumed:    resumed,
	}
	cb := m.onProgress
	ev := m.progress
	m.mu.Unlock()
	if cb != nil {
		cb(ev)
	}
	cp := *res
	return &cp, nil
}

func (m *Manager) pruneOldFiles(keepName string) {
	entries, err := os.ReadDir(m.updatesDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		n := e.Name()
		if n == keepName || n == readyMetaFileName || strings.HasPrefix(n, ".tmp-") {
			continue
		}
		_ = os.Remove(filepath.Join(m.updatesDir, n))
	}
}

func (m *Manager) resolveVerifiedFile(fileName string) (string, error) {
	name := strings.TrimSpace(fileName)
	if name == "" {
		m.mu.Lock()
		if m.lastReady != nil {
			name = m.lastReady.FileName
		}
		m.mu.Unlock()
	}
	if !safeFileNameRe.MatchString(name) || strings.Contains(name, "..") {
		return "", errors.New("invalid update file name")
	}
	absRoot, err := filepath.Abs(m.updatesDir)
	if err != nil {
		return "", err
	}
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", err
	}
	candidate := filepath.Join(realRoot, name)
	realTarget, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(realRoot, realTarget)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") || strings.ContainsAny(rel, `/\`) {
		return "", errors.New("update file escapes updates directory")
	}
	fi, err := os.Stat(realTarget)
	if err != nil || !fi.Mode().IsRegular() {
		return "", os.ErrNotExist
	}
	return realTarget, nil
}

// LaunchInstaller starts a previously downloaded, verified Windows .exe installer detached from this process.
func (m *Manager) LaunchInstaller(fileName string, silent bool) (string, error) {
	absPath, err := m.resolveVerifiedFile(fileName)
	if err != nil {
		return "", err
	}
	if !strings.HasSuffix(strings.ToLower(absPath), ".exe") {
		return "", errors.New("only verified .exe installers can be launched directly")
	}
	hdr := make([]byte, 2)
	f, err := os.Open(absPath)
	if err != nil {
		return "", err
	}
	_, rerr := io.ReadFull(f, hdr)
	_ = f.Close()
	if rerr != nil || hdr[0] != 'M' || hdr[1] != 'Z' {
		return "", errors.New("ERR_NOT_INSTALLER: target file is not a valid Windows executable")
	}
	if err := launchWindowsInstaller(absPath, silent); err != nil {
		return "", err
	}
	return absPath, nil
}

// RevealInFolder opens the OS file manager highlighting the downloaded update package.
func (m *Manager) RevealInFolder(fileName string) (string, error) {
	absPath, err := m.resolveVerifiedFile(fileName)
	if err != nil {
		return "", err
	}
	if err := revealFileInOS(absPath); err != nil {
		return "", err
	}
	return absPath, nil
}

// OpenExternalURL opens an allowlisted release URL in the user's default system browser.
func (m *Manager) OpenExternalURL(rawURL string) error {
	if !IsAllowedOpenExternalURL(rawURL) {
		return errors.New("only https:// or official release URLs can be opened externally")
	}
	return openURLInOS(strings.TrimSpace(rawURL))
}

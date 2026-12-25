package app

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/workspace"
)

const (
	externalHandlePrefix  = "@ext/"
	maxRecentExternalList = 20
	maxExternalSnaps      = 30
)

// ExternalFileEntry describes a user-approved `.tymp` / `.txt` file residing outside
// the active workspace directory (desktop GUI mode only).
type ExternalFileEntry struct {
	Handle   string `json:"handle"`
	AbsPath  string `json:"absPath"`
	Name     string `json:"name"`
	OpenedAt string `json:"openedAt"`
	Exists   bool   `json:"exists"`
}

// IsExternalHandle reports whether a score path refers to a desktop external file handle.
func IsExternalHandle(rel string) bool {
	return strings.HasPrefix(strings.TrimSpace(rel), externalHandlePrefix)
}

// ExternalFileRegistry manages an explicit allowlist of user-chosen `.tymp`/`.txt` files
// outside the active workspace directory. It is instantiated strictly in desktop GUI mode
// (`IsDesktop == true`) and never permits arbitrary path access over HTTP.
type ExternalFileRegistry struct {
	mu           sync.Mutex
	configPath   string
	snapshotBase string
	byHandle     map[string]ExternalFileEntry
	order        []string // newest first
}

func defaultExternalBaseDir() string {
	if cfg, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfg) != "" {
		return filepath.Join(cfg, "tymp-studio")
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, ".tymp-studio")
	}
	return filepath.Join(os.TempDir(), "tymp-studio")
}

// NewExternalFileRegistry creates a desktop external file registry backed by configPath
// (empty uses `<UserConfigDir>/tymp-studio/external_recent.json`).
func NewExternalFileRegistry(configPath string) *ExternalFileRegistry {
	base := defaultExternalBaseDir()
	cfg := strings.TrimSpace(configPath)
	if cfg == "" {
		cfg = filepath.Join(base, "external_recent.json")
	}
	snapBase := filepath.Join(filepath.Dir(cfg), "external-snapshots")
	r := &ExternalFileRegistry{
		configPath:   cfg,
		snapshotBase: snapBase,
		byHandle:     make(map[string]ExternalFileEntry),
	}
	r.loadRecentLocked()
	return r
}

func isAllowedExternalExt(p string) bool {
	ext := strings.ToLower(filepath.Ext(p))
	return ext == ".tymp" || ext == ".txt"
}

func sanitizeHandleName(name string) string {
	base := filepath.Base(strings.TrimSpace(name))
	if base == "" || base == "." || base == ".." {
		base = "score.tymp"
	}
	base = strings.ReplaceAll(base, "/", "_")
	base = strings.ReplaceAll(base, "\\", "_")
	base = strings.ReplaceAll(base, "\x00", "")
	return base
}

func canonicalExternalPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.Contains(trimmed, "\x00") {
		return "", fmt.Errorf("外部文件路径为空或包含非法字符")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", err
	}
	// Resolve symlinks on existing file or nearest existing parent directory
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(real), nil
	}
	parent := filepath.Dir(abs)
	if realParent, err := filepath.EvalSymlinks(parent); err == nil {
		return filepath.Clean(filepath.Join(realParent, filepath.Base(abs))), nil
	}
	return filepath.Clean(abs), nil
}

func makeExternalHandle(canonPath string) string {
	key := canonPath
	if runtime.GOOS == "windows" {
		key = strings.ToLower(key)
	}
	sum := sha256.Sum256([]byte(key))
	id := hex.EncodeToString(sum[:6]) // 12 hex chars
	return externalHandlePrefix + id + "/" + sanitizeHandleName(filepath.Base(canonPath))
}

func (r *ExternalFileRegistry) handleID(handle string) string {
	rest := strings.TrimPrefix(handle, externalHandlePrefix)
	if idx := strings.IndexByte(rest, '/'); idx > 0 {
		return rest[:idx]
	}
	sum := sha256.Sum256([]byte(handle))
	return hex.EncodeToString(sum[:6])
}

func (r *ExternalFileRegistry) loadRecentLocked() {
	b, err := os.ReadFile(r.configPath)
	if err != nil {
		return
	}
	var list []ExternalFileEntry
	if json.Unmarshal(b, &list) != nil {
		return
	}
	for _, e := range list {
		if !IsExternalHandle(e.Handle) || strings.TrimSpace(e.AbsPath) == "" {
			continue
		}
		if !isAllowedExternalExt(e.AbsPath) {
			continue
		}
		if _, dup := r.byHandle[e.Handle]; dup {
			continue
		}
		r.byHandle[e.Handle] = e
		r.order = append(r.order, e.Handle)
	}
}

func (r *ExternalFileRegistry) saveRecentLocked() {
	if err := os.MkdirAll(filepath.Dir(r.configPath), 0o700); err != nil {
		return
	}
	list := make([]ExternalFileEntry, 0, len(r.order))
	for _, h := range r.order {
		if e, ok := r.byHandle[h]; ok {
			list = append(list, e)
		}
	}
	b, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	tmp := r.configPath + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, r.configPath)
}

// Register adds or refreshes an explicitly approved local `.tymp`/`.txt` file in the registry.
func (r *ExternalFileRegistry) Register(absPath string, allowMissing bool) (ExternalFileEntry, error) {
	canon, err := canonicalExternalPath(absPath)
	if err != nil {
		return ExternalFileEntry{}, err
	}
	if !isAllowedExternalExt(canon) {
		return ExternalFileEntry{}, fmt.Errorf("仅支持直接原地打开/保存 .tymp 或 .txt 乐谱文件（当前: %s）", filepath.Base(canon))
	}
	st, serr := os.Stat(canon)
	if serr == nil {
		if st.IsDir() {
			return ExternalFileEntry{}, fmt.Errorf("目标是文件夹而非乐谱文件: %s", canon)
		}
	} else if !allowMissing {
		if errors.Is(serr, os.ErrNotExist) {
			return ExternalFileEntry{}, workspace.ErrNotFound
		}
		return ExternalFileEntry{}, serr
	}

	entry := ExternalFileEntry{
		Handle:   makeExternalHandle(canon),
		AbsPath:  canon,
		Name:     filepath.Base(canon),
		OpenedAt: time.Now().UTC().Format(time.RFC3339),
		Exists:   serr == nil,
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	r.byHandle[entry.Handle] = entry
	nextOrder := make([]string, 0, len(r.order)+1)
	nextOrder = append(nextOrder, entry.Handle)
	for _, h := range r.order {
		if h != entry.Handle {
			nextOrder = append(nextOrder, h)
		}
	}
	if len(nextOrder) > maxRecentExternalList {
		// Keep entries in map while trimming persisted MRU order only beyond cap
		nextOrder = nextOrder[:maxRecentExternalList]
	}
	r.order = nextOrder
	r.saveRecentLocked()
	return entry, nil
}

// Resolve translates an already-approved handle back to its canonical local filesystem path.
func (r *ExternalFileRegistry) Resolve(handle string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.byHandle[strings.TrimSpace(handle)]
	if !ok {
		return "", workspace.ErrPathEscape
	}
	return e.AbsPath, nil
}

// ListRecent returns recently opened external files (newest first) with live existence flags.
func (r *ExternalFileRegistry) ListRecent() []ExternalFileEntry {
	r.mu.Lock()
	list := make([]ExternalFileEntry, 0, len(r.order))
	for _, h := range r.order {
		if e, ok := r.byHandle[h]; ok {
			list = append(list, e)
		}
	}
	r.mu.Unlock()
	for i := range list {
		st, err := os.Stat(list[i].AbsPath)
		list[i].Exists = err == nil && !st.IsDir()
	}
	return list
}

func (r *ExternalFileRegistry) ReadFile(handle string) (content, sha, absPath string, err error) {
	absPath, err = r.Resolve(handle)
	if err != nil {
		return "", "", "", err
	}
	b, rerr := os.ReadFile(absPath)
	if rerr != nil {
		if errors.Is(rerr, os.ErrNotExist) {
			return "", "", absPath, workspace.ErrNotFound
		}
		return "", "", absPath, rerr
	}
	sum := sha256.Sum256(b)
	return string(b), hex.EncodeToString(sum[:]), absPath, nil
}

func atomicWriteFileBytes(target string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	var rb [6]byte
	_, _ = rand.Read(rb[:])
	tmp := fmt.Sprintf("%s.tmp.%s", target, hex.EncodeToString(rb[:]))
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (r *ExternalFileRegistry) AtomicWriteIfMatch(handle, content, expectedSHA string, saveSnapshot bool, reason string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.byHandle[strings.TrimSpace(handle)]
	if !ok {
		return "", workspace.ErrPathEscape
	}
	old, readErr := os.ReadFile(e.AbsPath)
	if expectedSHA != "" {
		if readErr != nil {
			if errors.Is(readErr, os.ErrNotExist) {
				return "", &workspace.ConflictError{ExpectedSHA: expectedSHA, CurrentSHA: ""}
			}
			return "", readErr
		}
		curSum := sha256.Sum256(old)
		curSHA := hex.EncodeToString(curSum[:])
		if !strings.EqualFold(curSHA, strings.TrimSpace(expectedSHA)) {
			return "", &workspace.ConflictError{ExpectedSHA: expectedSHA, CurrentSHA: curSHA}
		}
	}
	if saveSnapshot && readErr == nil && string(old) != content {
		_ = r.writeSnapshotLocked(e.Handle, old, reason)
	}
	data := []byte(content)
	if err := atomicWriteFileBytes(e.AbsPath, data); err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

func (r *ExternalFileRegistry) writeSnapshotLocked(handle string, data []byte, reason string) error {
	dir := filepath.Join(r.snapshotBase, r.handleID(handle))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if reason == "" {
		reason = "save"
	}
	reason = strings.Map(func(c rune) rune {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			return c
		}
		return '_'
	}, reason)
	now := time.Now()
	if reason == "autosave" {
		prefix := now.Format("20060102-1504")
		if entries, err := os.ReadDir(dir); err == nil {
			for _, ent := range entries {
				if strings.HasPrefix(ent.Name(), prefix) && strings.HasSuffix(ent.Name(), "_autosave.snap") {
					return nil
				}
			}
		}
	}
	name := fmt.Sprintf("%s_%s.snap", now.Format("20060102-150405.000"), reason)
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
		return err
	}
	if entries, err := os.ReadDir(dir); err == nil {
		var snaps []fs.DirEntry
		for _, ent := range entries {
			if !ent.IsDir() && strings.HasSuffix(ent.Name(), ".snap") {
				snaps = append(snaps, ent)
			}
		}
		if len(snaps) > maxExternalSnaps {
			sort.Slice(snaps, func(i, j int) bool { return snaps[i].Name() < snaps[j].Name() })
			for _, ent := range snaps[:len(snaps)-maxExternalSnaps] {
				_ = os.Remove(filepath.Join(dir, ent.Name()))
			}
		}
	}
	return nil
}

func (r *ExternalFileRegistry) ListSnapshots(handle string) ([]workspace.SnapshotInfo, error) {
	if _, err := r.Resolve(handle); err != nil {
		return nil, err
	}
	dir := filepath.Join(r.snapshotBase, r.handleID(handle))
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []workspace.SnapshotInfo
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".snap") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		base := strings.TrimSuffix(e.Name(), ".snap")
		reason := "save"
		if idx := strings.IndexByte(base, '_'); idx >= 0 {
			reason = base[idx+1:]
		}
		out = append(out, workspace.SnapshotInfo{
			ID:      e.Name(),
			Path:    handle,
			Created: info.ModTime().Format(time.RFC3339),
			Size:    info.Size(),
			Reason:  reason,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID > out[j].ID })
	return out, nil
}

func (r *ExternalFileRegistry) ReadSnapshot(handle, snapID string) (string, error) {
	if _, err := r.Resolve(handle); err != nil {
		return "", err
	}
	if strings.ContainsAny(snapID, `/\`) || strings.Contains(snapID, "..") || !strings.HasSuffix(snapID, ".snap") {
		return "", workspace.ErrPathEscape
	}
	dir := filepath.Join(r.snapshotBase, r.handleID(handle))
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", workspace.ErrNotFound
		}
		return "", err
	}
	snapPath := filepath.Join(realDir, snapID)
	realSnap, err := filepath.EvalSymlinks(snapPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", workspace.ErrNotFound
		}
		return "", err
	}
	if filepath.Dir(realSnap) != realDir {
		return "", workspace.ErrPathEscape
	}
	fi, err := os.Stat(realSnap)
	if err != nil {
		return "", err
	}
	if fi.Size() > 32<<20 {
		return "", errors.New("snapshot exceeds 32 MiB limit")
	}
	data, err := os.ReadFile(realSnap)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", workspace.ErrNotFound
		}
		return "", err
	}
	return string(data), nil
}

func (r *ExternalFileRegistry) RestoreSnapshot(handle, snapID string) (string, error) {
	if _, err := r.Resolve(handle); err != nil {
		return "", err
	}
	if strings.ContainsAny(snapID, `/\`) || strings.Contains(snapID, "..") || !strings.HasSuffix(snapID, ".snap") {
		return "", workspace.ErrPathEscape
	}
	snapPath := filepath.Join(r.snapshotBase, r.handleID(handle), snapID)
	data, err := os.ReadFile(snapPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", workspace.ErrNotFound
		}
		return "", err
	}
	if _, err := r.AtomicWriteIfMatch(handle, string(data), "", true, "pre-restore"); err != nil {
		return "", err
	}
	return string(data), nil
}

func (r *ExternalFileRegistry) LoadMeta(handle string) (*workspace.ProjectMeta, error) {
	absPath, err := r.Resolve(handle)
	if err != nil {
		return nil, err
	}
	b, rerr := os.ReadFile(absPath + ".tympproj.json")
	if rerr != nil {
		if errors.Is(rerr, os.ErrNotExist) {
			return &workspace.ProjectMeta{Version: 1, PitchMode: "octave-band", AuxMode: "auto", Mixer: map[string]workspace.MixerChannel{}}, nil
		}
		return nil, rerr
	}
	var pm workspace.ProjectMeta
	if err := json.Unmarshal(b, &pm); err != nil {
		return &workspace.ProjectMeta{Version: 1, PitchMode: "octave-band", AuxMode: "auto", Mixer: map[string]workspace.MixerChannel{}}, nil
	}
	if pm.Mixer == nil {
		pm.Mixer = map[string]workspace.MixerChannel{}
	}
	return &pm, nil
}

func (r *ExternalFileRegistry) SaveMeta(handle string, pm *workspace.ProjectMeta) error {
	absPath, err := r.Resolve(handle)
	if err != nil {
		return err
	}
	cp := *pm
	cp.Version = 1
	b, err := json.MarshalIndent(&cp, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFileBytes(absPath+".tympproj.json", b)
}

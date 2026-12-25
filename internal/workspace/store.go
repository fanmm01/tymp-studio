package workspace

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

var (
	ErrPathEscape    = errors.New("path escapes workspace sandbox")
	ErrNotFound      = errors.New("file not found")
	ErrAlreadyExists = errors.New("file already exists")
	ErrConflict      = errors.New("file modified on disk")
)

// ConflictError reports an optimistic-locking SHA-256 mismatch during AtomicWriteIfMatch.
type ConflictError struct {
	ExpectedSHA string
	CurrentSHA  string
}

func (e *ConflictError) Error() string {
	return fmt.Sprintf("文件已在磁盘上被其他操作修改（期望 %s，当前 %s）", shortSHA(e.ExpectedSHA), shortSHA(e.CurrentSHA))
}

func (e *ConflictError) Unwrap() error { return ErrConflict }

func shortSHA(s string) string {
	if len(s) > 12 {
		return s[:12]
	}
	if s == "" {
		return "<missing>"
	}
	return s
}

type Entry struct {
	Name    string `json:"name"`
	Path    string `json:"path"` // forward-slash relative path
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime string `json:"modTime"`
	IsScore bool   `json:"isScore"`
}

type MixerChannel struct {
	Volume float64 `json:"volume"` // 0..1.5 (1.0 default)
	Pan    float64 `json:"pan"`    // -1..1
	Mute   bool    `json:"mute"`
	Solo   bool    `json:"solo"`
}

// SparseLyricDraft stores Phase A zero-core-change lyric drafts for notes whose
// preceding slots are still empty; flushed into .tymp once preceding notes get lyrics.
type SparseLyricDraft struct {
	VoiceLine int    `json:"voiceLine"`
	Slot      int    `json:"slot"`
	Col       int    `json:"col"`
	Text      string `json:"text"`
}

// LyricPronunciation stores optional sidecar pronunciation/ruby overrides for a note slot
// (v1.5.0 Pillar 2c compatibility alongside inline `字[读音]` syntax).
type LyricPronunciation struct {
	VoiceLine int    `json:"voiceLine"`
	Slot      int    `json:"slot"`
	Col       int    `json:"col"`
	LyricText string `json:"lyricText"`
	Ruby      string `json:"ruby"`
	Lang      string `json:"lang,omitempty"`
}

type AIToolError struct {
	ToolName string `json:"toolName"`
	Error    string `json:"error"`
}

type AIArtifactRef struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Title          string `json:"title,omitempty"`
	Kind           string `json:"kind"`
	TurnID         string `json:"turnId,omitempty"`
	ConversationID string `json:"conversationId,omitempty"`
	Source         string `json:"source,omitempty"`
	SizeBytes      int64  `json:"sizeBytes"`
	CreatedAt      string `json:"createdAt,omitempty"`
	UpdatedAt      string `json:"updatedAt,omitempty"`
}

type AIStoredMessage struct {
	ID             string          `json:"id"`
	Role           string          `json:"role"` // user | ai
	TurnID         string          `json:"turnId,omitempty"`
	AISource       string          `json:"aiSource,omitempty"`
	Permission     string          `json:"permission,omitempty"`
	RequestedModel string          `json:"requestedModel,omitempty"`
	Model          string          `json:"model,omitempty"`
	Text           string          `json:"text"`
	Thoughts       []string        `json:"thoughts,omitempty"`
	Tools          []string        `json:"tools,omitempty"`
	ToolErrors     []AIToolError   `json:"toolErrors,omitempty"`
	Artifacts      []AIArtifactRef `json:"artifacts,omitempty"`
	Error          string          `json:"error,omitempty"`
	Timestamp      string          `json:"timestamp"`
}

type AISessionRecord struct {
	ID             string            `json:"id"`
	Title          string            `json:"title"`
	Source         string            `json:"source,omitempty"` // local | cloud
	ConversationID string            `json:"conversationId,omitempty"`
	CreatedAt      string            `json:"createdAt"`
	UpdatedAt      string            `json:"updatedAt"`
	LastModel      string            `json:"lastModel,omitempty"`
	Messages       []AIStoredMessage `json:"messages"`
}

type ProjectMeta struct {
	Version                int                     `json:"version"`
	PitchMode              string                  `json:"pitchMode,omitempty"` // octave-band | diatonic-roll | chromatic-roll
	AuxMode                string                  `json:"auxMode,omitempty"`   // auto | expanded | compact
	CollapsedVoices        []int                   `json:"collapsedVoices,omitempty"`
	Mixer                  map[string]MixerChannel `json:"mixer,omitempty"`
	ConversationID         string                  `json:"conversationId,omitempty"`
	CloudConversationID    string                  `json:"cloudConversationId,omitempty"`
	AISessions             []AISessionRecord       `json:"aiSessions,omitempty"`
	ActiveAISessionID      string                  `json:"activeAiSessionId,omitempty"`
	ActiveCloudAISessionID string                  `json:"activeCloudAiSessionId,omitempty"`
	Sv2InstanceID          string                  `json:"sv2InstanceId,omitempty"`
	Sv2ProjectFilter       string                  `json:"sv2ProjectFilter,omitempty"`
	LyricDrafts            []SparseLyricDraft      `json:"lyricDrafts,omitempty"`
	LyricPronunciations    []LyricPronunciation    `json:"lyricPronunciations,omitempty"`
	VocalEngineByVoice     map[string]string       `json:"vocalEngineByVoice,omitempty"`
	VocalSingerByVoice     map[string]string       `json:"vocalSingerByVoice,omitempty"`
	CustomKeymap           map[string]string       `json:"customKeymap,omitempty"`
}

type SnapshotInfo struct {
	ID      string `json:"id"`
	Path    string `json:"path"`
	Created string `json:"created"`
	Size    int64  `json:"size"`
	Reason  string `json:"reason"`
}

type Store struct {
	mu       sync.RWMutex
	root     string
	realRoot string
}

func NewStore(root string) (*Store, error) {
	if root == "" {
		root = "."
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return nil, err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		real = abs
	}
	return &Store{root: abs, realRoot: real}, nil
}

func (s *Store) Root() string { return s.root }

func isReservedWindowsName(seg string) bool {
	base := seg
	if dot := strings.IndexByte(base, '.'); dot >= 0 {
		base = base[:dot]
	}
	switch strings.ToUpper(base) {
	case "CON", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return true
	}
	return false
}

// SafePath validates and resolves a workspace-relative path strictly inside root.
// Allows "" or "." to resolve to s.realRoot (for directory listing); file operations
// MUST use SafeFilePath to reject s.realRoot itself.
func (s *Store) SafePath(rel string) (string, error) {
	rel = strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/")
	if rel == "" || rel == "." {
		return s.realRoot, nil
	}
	if strings.HasPrefix(rel, "/") || strings.Contains(rel, "\x00") || strings.Contains(rel, ":") {
		return "", ErrPathEscape
	}
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", ErrPathEscape
		}
		// Block all hidden/system dot-prefixed segments (.agents, .tymp-*, .git, .gemini, etc.)
		// and reserved virtual-handle segments (@ext/*).
		if strings.HasPrefix(seg, ".") || strings.HasPrefix(seg, "@") {
			return "", ErrPathEscape
		}
		// Block Windows NTFS trailing dot/space normalization bypasses (e.g. ".tymp-users.json.")
		if strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") {
			return "", ErrPathEscape
		}
		if isReservedWindowsName(seg) {
			return "", ErrPathEscape
		}
	}
	cleaned := filepath.Clean(filepath.FromSlash(rel))
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(os.PathSeparator)) || filepath.IsAbs(cleaned) {
		return "", ErrPathEscape
	}
	joined := filepath.Join(s.realRoot, cleaned)
	// Walk up to the deepest existing ancestor to resolve symlinks safely
	probe := joined
	var tail []string
	for {
		if real, err := filepath.EvalSymlinks(probe); err == nil {
			res := real
			for i := len(tail) - 1; i >= 0; i-- {
				res = filepath.Join(res, tail[i])
			}
			if !isInside(s.realRoot, res) {
				return "", ErrPathEscape
			}
			return res, nil
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			return "", ErrPathEscape
		}
		tail = append(tail, filepath.Base(probe))
		probe = parent
	}
}

// SafeFilePath validates a workspace-relative path and guarantees it points strictly inside
// (and never equals) s.realRoot, preventing parent-directory escapes in meta/export suffixes.
func (s *Store) SafeFilePath(rel string) (string, error) {
	p, err := s.SafePath(rel)
	if err != nil {
		return "", err
	}
	if strings.EqualFold(filepath.Clean(p), filepath.Clean(s.realRoot)) {
		return "", ErrPathEscape
	}
	return p, nil
}

func isInside(base, target string) bool {
	b := filepath.Clean(base)
	t := filepath.Clean(target)
	if strings.EqualFold(b, t) {
		return true
	}
	sep := string(os.PathSeparator)
	if !strings.HasSuffix(b, sep) {
		b += sep
	}
	// Case-insensitive prefix check on Windows, safe on POSIX too via filepath.Rel
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+sep) && !filepath.IsAbs(rel)
}

func isScoreExt(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	return ext == ".tymp" || ext == ".txt"
}

func (s *Store) ListFiles(relDir string) ([]Entry, error) {
	dir, err := s.SafePath(relDir)
	if err != nil {
		return nil, err
	}
	var out []Entry
	err = filepath.WalkDir(dir, func(p string, d fs.DirEntry, werr error) error {
		if werr != nil {
			return nil
		}
		if p == dir {
			return nil
		}
		name := d.Name()
		if d.IsDir() && (name == ".git" || name == ".tymp-history" || name == "node_modules" || strings.HasPrefix(name, ".")) {
			return filepath.SkipDir
		}
		if strings.HasPrefix(name, ".tymp-") || strings.HasSuffix(name, ".tympproj.json") || strings.Contains(name, ".tmp.") {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(s.realRoot, p)
		if err != nil {
			return nil
		}
		out = append(out, Entry{
			Name:    name,
			Path:    filepath.ToSlash(rel),
			IsDir:   d.IsDir(),
			Size:    info.Size(),
			ModTime: info.ModTime().Format(time.RFC3339),
			IsScore: !d.IsDir() && isScoreExt(name),
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return strings.ToLower(out[i].Path) < strings.ToLower(out[j].Path)
	})
	return out, nil
}

func (s *Store) ReadFile(rel string) (string, string, error) {
	p, err := s.SafeFilePath(rel)
	if err != nil {
		return "", "", err
	}
	b, err := os.ReadFile(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", ErrNotFound
		}
		return "", "", err
	}
	sum := sha256.Sum256(b)
	return string(b), hex.EncodeToString(sum[:]), nil
}

// CreateExclusive creates a new file atomically (O_CREATE|O_EXCL) and returns ErrAlreadyExists
// without overwriting or touching the existing file if the target path already exists.
func (s *Store) CreateExclusive(rel, content string) (string, error) {
	p, err := s.SafeFilePath(rel)
	if err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return "", err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", ErrAlreadyExists
		}
		return "", err
	}
	data := []byte(content)
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(p)
		return "", err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(p)
		return "", err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(p)
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

// AtomicWriteIfMatch writes content under s.mu.Lock(); when expectedSHA is non-empty,
// verifies the current on-disk SHA-256 matches inside the SAME critical section before writing,
// returning *ConflictError (wrapping ErrConflict) on mismatch.
func (s *Store) AtomicWriteIfMatch(rel, content, expectedSHA string, saveSnapshot bool, reason string) (string, error) {
	p, err := s.SafeFilePath(rel)
	if err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return "", err
	}
	old, readErr := os.ReadFile(p)
	if expectedSHA != "" {
		if readErr != nil {
			if errors.Is(readErr, os.ErrNotExist) {
				return "", &ConflictError{ExpectedSHA: expectedSHA, CurrentSHA: ""}
			}
			return "", readErr
		}
		curSum := sha256.Sum256(old)
		curSHA := hex.EncodeToString(curSum[:])
		if !strings.EqualFold(curSHA, strings.TrimSpace(expectedSHA)) {
			return "", &ConflictError{ExpectedSHA: expectedSHA, CurrentSHA: curSHA}
		}
	}
	if saveSnapshot && readErr == nil && string(old) != content {
		_ = s.writeSnapshotLocked(rel, old, reason)
	}
	data := []byte(content)
	if err := atomicWriteBytes(p, data); err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

func (s *Store) AtomicWrite(rel, content string, saveSnapshot bool, reason string) (string, error) {
	return s.AtomicWriteIfMatch(rel, content, "", saveSnapshot, reason)
}

func atomicWriteBytes(target string, data []byte) error {
	var rb [6]byte
	_, _ = rand.Read(rb[:])
	tmp := fmt.Sprintf("%s.tmp.%s", target, hex.EncodeToString(rb[:]))
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		// Windows overwrite fallback if target is locked momentarily
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

type historyMeta struct {
	Path string `json:"path"`
}

func normalizeRelPath(rel string) string {
	clean := path.Clean(strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/"))
	clean = strings.TrimPrefix(clean, "./")
	clean = strings.TrimPrefix(clean, "/")
	return clean
}

// historyDirV2 hashes the normalized relative path so distinct files such as
// `a/b.tymp` and `a__b.tymp` NEVER share a snapshot directory.
func (s *Store) historyDirV2(rel string) (string, string) {
	norm := normalizeRelPath(rel)
	sum := sha256.Sum256([]byte(norm))
	key := "v2_" + hex.EncodeToString(sum[:12])
	return filepath.Join(s.realRoot, ".tymp-history", key), norm
}

func (s *Store) historyDirLegacy(rel string) string {
	norm := normalizeRelPath(rel)
	safe := strings.ReplaceAll(norm, "/", "__")
	return filepath.Join(s.realRoot, ".tymp-history", safe)
}

func (s *Store) legacyHistoryAmbiguous(normRel string) bool {
	targetKey := strings.ReplaceAll(normRel, "/", "__")
	matches := 0
	_ = filepath.WalkDir(s.realRoot, func(p string, d fs.DirEntry, werr error) error {
		if werr != nil || p == s.realRoot {
			return nil
		}
		name := d.Name()
		if d.IsDir() && (name == ".git" || name == ".tymp-history" || name == "node_modules" || strings.HasPrefix(name, ".")) {
			return filepath.SkipDir
		}
		if d.IsDir() {
			return nil
		}
		r, err := filepath.Rel(s.realRoot, p)
		if err != nil {
			return nil
		}
		nr := normalizeRelPath(r)
		if strings.ReplaceAll(nr, "/", "__") == targetKey {
			matches++
			if matches > 1 || nr != normRel {
				return fs.SkipAll
			}
		}
		return nil
	})
	return matches > 1
}

func verifyHistoryMeta(dir, normRel string) bool {
	b, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil {
		return false
	}
	var hm historyMeta
	if json.Unmarshal(b, &hm) != nil {
		return false
	}
	return normalizeRelPath(hm.Path) == normRel
}

// resolveHistoryDirForRead returns the verified snapshot directory for `rel`.
// Falls back to unambiguous legacy directories when no v2 directory exists yet.
func (s *Store) resolveHistoryDirForRead(rel string) (string, bool) {
	v2, norm := s.historyDirV2(rel)
	if st, err := os.Stat(v2); err == nil && st.IsDir() {
		if !verifyHistoryMeta(v2, norm) {
			return "", false
		}
		return v2, true
	}
	leg := s.historyDirLegacy(norm)
	if st, err := os.Stat(leg); err == nil && st.IsDir() {
		if s.legacyHistoryAmbiguous(norm) {
			return "", false
		}
		return leg, true
	}
	return "", false
}

func (s *Store) writeSnapshotLocked(rel string, data []byte, reason string) error {
	dir, norm := s.historyDirV2(rel)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	metaFile := filepath.Join(dir, "meta.json")
	if _, err := os.Stat(metaFile); errors.Is(err, os.ErrNotExist) {
		mb, _ := json.Marshal(historyMeta{Path: norm})
		_ = os.WriteFile(metaFile, mb, 0o644)
	} else if !verifyHistoryMeta(dir, norm) {
		return fmt.Errorf("snapshot directory ownership mismatch for %s", norm)
	}
	if reason == "" {
		reason = "save"
	}
	reason = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, reason)
	now := time.Now()
	if reason == "autosave" {
		// A score may be saved every second. Keep only its first recovery point per minute.
		prefix := now.Format("20060102-1504")
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), prefix) && strings.HasSuffix(e.Name(), "_autosave.snap") {
				return nil
			}
		}
	}
	name := fmt.Sprintf("%s_%s.snap", now.Format("20060102-150405.000"), reason)
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
		return err
	}
	// Rotate: keep latest 30 .snap files (never deleting meta.json!)
	entries, err := os.ReadDir(dir)
	if err == nil {
		var snaps []fs.DirEntry
		for _, e := range entries {
			if !e.IsDir() && strings.HasSuffix(e.Name(), ".snap") {
				snaps = append(snaps, e)
			}
		}
		if len(snaps) > 30 {
			sort.Slice(snaps, func(i, j int) bool { return snaps[i].Name() < snaps[j].Name() })
			for _, e := range snaps[:len(snaps)-30] {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	return nil
}

func (s *Store) ListSnapshots(rel string) ([]SnapshotInfo, error) {
	if _, err := s.SafeFilePath(rel); err != nil {
		return nil, err
	}
	dir, ok := s.resolveHistoryDirForRead(rel)
	if !ok {
		return nil, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []SnapshotInfo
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
		out = append(out, SnapshotInfo{
			ID:      e.Name(),
			Path:    rel,
			Created: info.ModTime().Format(time.RFC3339),
			Size:    info.Size(),
			Reason:  reason,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID > out[j].ID })
	return out, nil
}

func (s *Store) ReadSnapshot(rel, snapID string) (string, error) {
	if _, err := s.SafeFilePath(rel); err != nil {
		return "", err
	}
	if strings.ContainsAny(snapID, `/\`) || strings.Contains(snapID, "..") || !strings.HasSuffix(snapID, ".snap") {
		return "", ErrPathEscape
	}
	dir, ok := s.resolveHistoryDirForRead(rel)
	if !ok {
		return "", ErrNotFound
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	snapPath := filepath.Join(realDir, snapID)
	realSnap, err := filepath.EvalSymlinks(snapPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	if filepath.Dir(realSnap) != realDir {
		return "", ErrPathEscape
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
			return "", ErrNotFound
		}
		return "", err
	}
	return string(data), nil
}

func (s *Store) RestoreSnapshot(rel, snapID string) (string, error) {
	content, err := s.ReadSnapshot(rel, snapID)
	if err != nil {
		return "", err
	}
	if _, err := s.AtomicWrite(rel, content, true, "pre-restore"); err != nil {
		return "", err
	}
	return content, nil
}

func (s *Store) DeleteFile(rel string) error {
	return s.DeleteFileIfMatch(rel, "")
}

// SaveSnapshot unconditionally persists a recovery snapshot of the current on-disk file
// under store mutex (used before cloud-remote deletes where file content hasn't changed).
func (s *Store) SaveSnapshot(rel, reason string) error {
	p, err := s.SafeFilePath(rel)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, rerr := os.ReadFile(p)
	if rerr != nil {
		if errors.Is(rerr, os.ErrNotExist) {
			return ErrNotFound
		}
		return rerr
	}
	return s.writeSnapshotLocked(rel, cur, reason)
}

// DeleteFileIfMatch removes a file after verifying expectedSHA (when non-empty) under store mutex.
// Returns *ConflictError if disk content differs from expectedSHA, or ErrNotFound if already missing.
func (s *Store) DeleteFileIfMatch(rel, expectedSHA string) error {
	p, err := s.SafeFilePath(rel)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(expectedSHA) != "" {
		cur, rerr := os.ReadFile(p)
		if rerr != nil {
			if errors.Is(rerr, os.ErrNotExist) {
				return ErrNotFound
			}
			return rerr
		}
		sum := sha256.Sum256(cur)
		curSHA := hex.EncodeToString(sum[:])
		if !strings.EqualFold(curSHA, strings.TrimSpace(expectedSHA)) {
			return &ConflictError{ExpectedSHA: expectedSHA, CurrentSHA: curSHA}
		}
	}
	if err := os.Remove(p); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	return nil
}

func (s *Store) CreateDir(rel string) error {
	p, err := s.SafePath(rel)
	if err != nil {
		return err
	}
	return os.MkdirAll(p, 0o755)
}

func (s *Store) metaPath(rel string) (string, error) {
	p, err := s.SafeFilePath(rel)
	if err != nil {
		return "", err
	}
	return p + ".tympproj.json", nil
}

func (s *Store) LoadMeta(rel string) (*ProjectMeta, error) {
	mp, err := s.metaPath(rel)
	if err != nil {
		return nil, err
	}
	b, err := os.ReadFile(mp)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &ProjectMeta{Version: 1, PitchMode: "octave-band", AuxMode: "auto", Mixer: map[string]MixerChannel{}}, nil
		}
		return nil, err
	}
	var pm ProjectMeta
	if err := json.Unmarshal(b, &pm); err != nil {
		return &ProjectMeta{Version: 1, PitchMode: "octave-band", AuxMode: "auto", Mixer: map[string]MixerChannel{}}, nil
	}
	if pm.Mixer == nil {
		pm.Mixer = map[string]MixerChannel{}
	}
	return &pm, nil
}

const (
	maxStoredAISessions     = 30
	maxStoredAIMsgsPerSess  = 120
	maxStoredAIThoughts     = 20
	maxStoredAIThoughtRunes = 2000
	maxStoredAITextRunes    = 32000
)

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || len(s) <= maxRunes {
		return s
	}
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes])
}

func sanitizeAISessions(sessions []AISessionRecord, activeLocal, activeCloud string) []AISessionRecord {
	if len(sessions) == 0 {
		return nil
	}
	cp := make([]AISessionRecord, 0, len(sessions))
	seen := make(map[string]bool, len(sessions))
	for _, s := range sessions {
		id := strings.TrimSpace(s.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		s.ID = id
		s.Title = truncateRunes(strings.TrimSpace(s.Title), 120)
		if s.Source != "cloud" {
			s.Source = "local"
		}
		msgs := s.Messages
		if len(msgs) > maxStoredAIMsgsPerSess {
			msgs = msgs[len(msgs)-maxStoredAIMsgsPerSess:]
		}
		cleanMsgs := make([]AIStoredMessage, 0, len(msgs))
		for _, m := range msgs {
			m.Text = truncateRunes(m.Text, maxStoredAITextRunes)
			m.Error = truncateRunes(m.Error, 4000)
			if len(m.Thoughts) > maxStoredAIThoughts {
				m.Thoughts = m.Thoughts[len(m.Thoughts)-maxStoredAIThoughts:]
			}
			if len(m.Thoughts) > 0 {
				th := make([]string, len(m.Thoughts))
				for i, t := range m.Thoughts {
					th[i] = truncateRunes(t, maxStoredAIThoughtRunes)
				}
				m.Thoughts = th
			}
			cleanMsgs = append(cleanMsgs, m)
		}
		s.Messages = cleanMsgs
		cp = append(cp, s)
	}
	if len(cp) > maxStoredAISessions {
		sort.SliceStable(cp, func(i, j int) bool {
			iAct := cp[i].ID == activeLocal || cp[i].ID == activeCloud
			jAct := cp[j].ID == activeLocal || cp[j].ID == activeCloud
			if iAct != jAct {
				return iAct
			}
			return cp[i].UpdatedAt > cp[j].UpdatedAt
		})
		cp = cp[:maxStoredAISessions]
	}
	return cp
}

func (s *Store) SaveMeta(rel string, pm *ProjectMeta) error {
	mp, err := s.metaPath(rel)
	if err != nil {
		return err
	}
	cp := *pm
	cp.Version = 1
	cp.AISessions = sanitizeAISessions(cp.AISessions, cp.ActiveAISessionID, cp.ActiveCloudAISessionID)
	b, err := json.MarshalIndent(&cp, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteBytes(mp, b)
}

// CreateTurnSnapshot saves exact copies of existing files before an autonomous AI turn.
func (s *Store) CreateTurnSnapshot(turnID string, relPaths []string) (map[string]bool, error) {
	dir := filepath.Join(s.realRoot, ".tymp-history", "ai-turns", turnID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	existed := make(map[string]bool)
	for _, rel := range relPaths {
		p, err := s.SafeFilePath(rel)
		if err != nil {
			continue
		}
		b, err := os.ReadFile(p)
		if err != nil {
			existed[rel] = false
			continue
		}
		existed[rel] = true
		dst := filepath.Join(dir, strings.ReplaceAll(filepath.ToSlash(rel), "/", "__"))
		if err := os.WriteFile(dst, b, 0o644); err != nil {
			return nil, err
		}
	}
	return existed, nil
}

func (s *Store) RollbackTurnSnapshot(turnID string, existed map[string]bool) error {
	dir := filepath.Join(s.realRoot, ".tymp-history", "ai-turns", turnID)
	for rel, had := range existed {
		p, err := s.SafeFilePath(rel)
		if err != nil {
			continue
		}
		if !had {
			_ = os.Remove(p)
			continue
		}
		src := filepath.Join(dir, strings.ReplaceAll(filepath.ToSlash(rel), "/", "__"))
		b, err := os.ReadFile(src)
		if err != nil {
			return err
		}
		if err := atomicWriteBytes(p, b); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) AppendAudit(entry any) error {
	b, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	p := filepath.Join(s.realRoot, ".tymp-audit.jsonl")
	s.mu.Lock()
	defer s.mu.Unlock()
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_ = os.Chmod(p, 0o600)
	_, err = f.Write(append(b, '\n'))
	return err
}

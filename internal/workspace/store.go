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
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

var (
	ErrPathEscape = errors.New("path escapes workspace sandbox")
	ErrNotFound   = errors.New("file not found")
)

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

type ProjectMeta struct {
	Version          int                     `json:"version"`
	PitchMode        string                  `json:"pitchMode,omitempty"` // octave-band | diatonic-roll | chromatic-roll
	AuxMode          string                  `json:"auxMode,omitempty"`   // auto | expanded | compact
	CollapsedVoices  []int                   `json:"collapsedVoices,omitempty"`
	Mixer            map[string]MixerChannel `json:"mixer,omitempty"`
	ConversationID   string                  `json:"conversationId,omitempty"`
	Sv2InstanceID    string                  `json:"sv2InstanceId,omitempty"`
	Sv2ProjectFilter string                  `json:"sv2ProjectFilter,omitempty"`
	LyricDrafts      []SparseLyricDraft      `json:"lyricDrafts,omitempty"`
	CustomKeymap     map[string]string       `json:"customKeymap,omitempty"`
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

// SafePath validates and resolves a workspace-relative path strictly inside root.
func (s *Store) SafePath(rel string) (string, error) {
	rel = strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/")
	if rel == "" || rel == "." {
		return s.realRoot, nil
	}
	if strings.HasPrefix(rel, "/") || strings.Contains(rel, "\x00") {
		return "", ErrPathEscape
	}
	if len(rel) >= 2 && rel[1] == ':' {
		return "", ErrPathEscape
	}
	cleaned := filepath.Clean(filepath.FromSlash(rel))
	if cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(os.PathSeparator)) || filepath.IsAbs(cleaned) {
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
	p, err := s.SafePath(rel)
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

func (s *Store) AtomicWrite(rel, content string, saveSnapshot bool, reason string) (string, error) {
	p, err := s.SafePath(rel)
	if err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return "", err
	}
	if saveSnapshot {
		if old, err := os.ReadFile(p); err == nil && string(old) != content {
			_ = s.writeSnapshotLocked(rel, old, reason)
		}
	}
	if err := atomicWriteBytes(p, []byte(content)); err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:]), nil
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

func (s *Store) historyDir(rel string) string {
	safe := strings.ReplaceAll(filepath.ToSlash(rel), "/", "__")
	return filepath.Join(s.realRoot, ".tymp-history", safe)
}

func (s *Store) writeSnapshotLocked(rel string, data []byte, reason string) error {
	dir := s.historyDir(rel)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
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
	name := fmt.Sprintf("%s_%s.snap", time.Now().Format("20060102-150405.000"), reason)
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
		return err
	}
	// Rotate: keep latest 30 snapshots
	entries, err := os.ReadDir(dir)
	if err == nil && len(entries) > 30 {
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, e := range entries[:len(entries)-30] {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
	return nil
}

func (s *Store) ListSnapshots(rel string) ([]SnapshotInfo, error) {
	if _, err := s.SafePath(rel); err != nil {
		return nil, err
	}
	dir := s.historyDir(rel)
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

func (s *Store) RestoreSnapshot(rel, snapID string) (string, error) {
	if strings.ContainsAny(snapID, `/\`) || strings.Contains(snapID, "..") {
		return "", ErrPathEscape
	}
	snapPath := filepath.Join(s.historyDir(rel), snapID)
	data, err := os.ReadFile(snapPath)
	if err != nil {
		return "", err
	}
	if _, err := s.AtomicWrite(rel, string(data), true, "pre-restore"); err != nil {
		return "", err
	}
	return string(data), nil
}

func (s *Store) DeleteFile(rel string) error {
	p, err := s.SafePath(rel)
	if err != nil {
		return err
	}
	if strings.EqualFold(p, s.realRoot) {
		return ErrPathEscape
	}
	return os.Remove(p)
}

func (s *Store) CreateDir(rel string) error {
	p, err := s.SafePath(rel)
	if err != nil {
		return err
	}
	return os.MkdirAll(p, 0o755)
}

func (s *Store) metaPath(rel string) (string, error) {
	p, err := s.SafePath(rel)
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

func (s *Store) SaveMeta(rel string, pm *ProjectMeta) error {
	mp, err := s.metaPath(rel)
	if err != nil {
		return err
	}
	pm.Version = 1
	b, err := json.MarshalIndent(pm, "", "  ")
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
		p, err := s.SafePath(rel)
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
		p, err := s.SafePath(rel)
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
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(b, '\n'))
	return err
}

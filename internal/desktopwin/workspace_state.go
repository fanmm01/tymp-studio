package desktopwin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

type workspaceStateFile struct {
	WorkspaceDir string `json:"workspaceDir"`
}

// DefaultWorkspaceStatePath returns %APPDATA%/TympStudio/workspace_state.json (or OS equivalent).
func DefaultWorkspaceStatePath() string {
	if cfg, err := os.UserConfigDir(); err == nil && cfg != "" {
		return filepath.Join(cfg, "TympStudio", "workspace_state.json")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".tymp-studio", "workspace_state.json")
	}
	return ""
}

// LoadLastWorkspace reads the last user-chosen desktop workspace directory if recorded.
func LoadLastWorkspace(statePath string) string {
	if strings.TrimSpace(statePath) == "" {
		return ""
	}
	raw, err := os.ReadFile(statePath)
	if err != nil {
		return ""
	}
	var st workspaceStateFile
	if err := json.Unmarshal(raw, &st); err != nil {
		return ""
	}
	return strings.TrimSpace(st.WorkspaceDir)
}

// SaveLastWorkspace atomically persists the active desktop workspace directory.
func SaveLastWorkspace(statePath, dir string) error {
	statePath = strings.TrimSpace(statePath)
	dir = strings.TrimSpace(dir)
	if statePath == "" || dir == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(statePath), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(workspaceStateFile{WorkspaceDir: dir}, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := statePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, statePath)
}

// IsWritableDir checks whether dir (or its nearest existing ancestor if dir does not yet exist)
// allows creating files under the current user token (rejecting read-only Program Files).
func IsWritableDir(dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	cur := filepath.Clean(dir)
	for {
		st, err := os.Stat(cur)
		if err == nil {
			if !st.IsDir() {
				return false
			}
			f, cerr := os.CreateTemp(cur, ".tymp-write-probe-*")
			if cerr != nil {
				return false
			}
			name := f.Name()
			_ = f.Close()
			_ = os.Remove(name)
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
}

// ResolveDesktopDefaultWorkspace selects a guaranteed-writable workspace directory for desktop launches:
//  1. User's last explicitly chosen workspace (from statePath) if it still exists and is writable.
//  2. Existing writable `sample_workspace` near cwd or executable (dev repo / portable tree).
//  3. Per-user Documents folder (`~/Documents/Tymp Studio`), falling back to OS config/cache dir,
//     so installations under read-only `C:\Program Files\Tymp Studio` never fail with Access Denied.
func ResolveDesktopDefaultWorkspace(cwd, exeDir, statePath string) string {
	if last := LoadLastWorkspace(statePath); last != "" {
		if st, err := os.Stat(last); err == nil && st.IsDir() && IsWritableDir(last) {
			if abs, err := filepath.Abs(last); err == nil {
				return abs
			}
			return last
		}
	}

	var devCandidates []string
	if strings.TrimSpace(cwd) != "" {
		devCandidates = append(devCandidates,
			filepath.Join(cwd, "sample_workspace"),
			filepath.Join(cwd, "..", "sample_workspace"),
			filepath.Join(cwd, "..", "..", "sample_workspace"),
		)
	}
	if strings.TrimSpace(exeDir) != "" {
		devCandidates = append(devCandidates,
			filepath.Join(exeDir, "sample_workspace"),
			filepath.Join(exeDir, "..", "sample_workspace"),
			filepath.Join(exeDir, "..", "..", "sample_workspace"),
		)
	}
	for _, c := range devCandidates {
		if st, err := os.Stat(c); err == nil && st.IsDir() && IsWritableDir(c) {
			if abs, err := filepath.Abs(c); err == nil {
				return abs
			}
			return c
		}
	}

	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		docs := filepath.Join(home, "Documents", "Tymp Studio")
		if IsWritableDir(docs) {
			return docs
		}
	}
	if cfg, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfg) != "" {
		ws := filepath.Join(cfg, "TympStudio", "workspace")
		if IsWritableDir(ws) {
			return ws
		}
	}
	return filepath.Join(os.TempDir(), "TympStudio-workspace")
}

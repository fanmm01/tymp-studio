package desktopwin

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspaceStatePersistenceAndDefaultResolution(t *testing.T) {
	tmp := t.TempDir()
	stateFile := filepath.Join(tmp, "TympStudio", "workspace_state.json")

	// 1. Save & reload persisted workspace
	wsA := filepath.Join(tmp, "my_scores")
	if err := os.MkdirAll(wsA, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := SaveLastWorkspace(stateFile, wsA); err != nil {
		t.Fatalf("SaveLastWorkspace: %v", err)
	}
	if got := LoadLastWorkspace(stateFile); got != wsA {
		t.Fatalf("LoadLastWorkspace = %q, want %q", got, wsA)
	}

	// 2. Persisted workspace wins over dev sample_workspace
	devRoot := filepath.Join(tmp, "repo")
	devSample := filepath.Join(devRoot, "sample_workspace")
	if err := os.MkdirAll(devSample, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := ResolveDesktopDefaultWorkspace(devRoot, devRoot, stateFile); got != wsA {
		t.Fatalf("expected persisted workspace %q, got %q", wsA, got)
	}

	// 3. When no persisted workspace exists, existing writable sample_workspace is picked
	emptyState := filepath.Join(tmp, "missing_state.json")
	if got := ResolveDesktopDefaultWorkspace(devRoot, devRoot, emptyState); got != devSample {
		t.Fatalf("expected dev sample_workspace %q, got %q", devSample, got)
	}

	// 4. When installed outside a dev repo (no sample_workspace anywhere near installDir),
	// MUST NOT return "<installDir>/sample_workspace" — must resolve to a user-writable Documents/config folder!
	fakeProgramFiles := filepath.Join(tmp, "ProgramFiles", "Tymp Studio")
	if err := os.MkdirAll(fakeProgramFiles, 0o755); err != nil {
		t.Fatal(err)
	}
	gotInstalled := ResolveDesktopDefaultWorkspace(fakeProgramFiles, fakeProgramFiles, emptyState)
	if filepath.Clean(gotInstalled) == filepath.Clean(filepath.Join(fakeProgramFiles, "sample_workspace")) {
		t.Fatalf("installed app must NOT default to installDir/sample_workspace: %q", gotInstalled)
	}
	if !IsWritableDir(gotInstalled) {
		t.Fatalf("resolved installed workspace must be writable: %q", gotInstalled)
	}
}

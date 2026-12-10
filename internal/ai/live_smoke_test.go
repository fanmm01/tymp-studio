package ai_test

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/workspace"
)

// TestLiveAgy15OrchestratorSmoke exercises Orchestrator.StartChat against the host's real
// `agy` CLI binary in read-only `--mode plan --sandbox`. Skipped unless TYMP_LIVE_AGY_SMOKE=1.
func TestLiveAgy15OrchestratorSmoke(t *testing.T) {
	if os.Getenv("TYMP_LIVE_AGY_SMOKE") != "1" {
		t.Skip("set TYMP_LIVE_AGY_SMOKE=1 to run live agy CLI smoke test")
	}
	ws := t.TempDir()
	score := "Smoke Test by Author\ninstruments:PNO\n#timestamp:||| . . . |\n{ |4/4 |=C |vb120||\nmelody >4  ||1 2 3 4 |\n}          ||\n"
	if err := os.WriteFile(filepath.Join(ws, "smoke.tymp"), []byte(score), 0o644); err != nil {
		t.Fatal(err)
	}
	store, err := workspace.NewStore(ws)
	if err != nil {
		t.Fatal(err)
	}
	eng := engine.New("")
	defer eng.Close()

	var (
		mu             sync.Mutex
		delta          strings.Builder
		confirmedModel string
		errMsg         string
		doneCh         = make(chan struct{})
		once           sync.Once
	)
	orch := ai.NewOrchestrator(ai.Config{
		SelfExePath: "", // omit MCP child process for pure CLI stream-json smoke
	}, store, eng, func(ev ai.StreamEvent) {
		mu.Lock()
		if ev.Model != "" {
			confirmedModel = ev.Model
		}
		if ev.Type == "delta" {
			delta.WriteString(ev.Text)
		}
		if ev.Type == "error" {
			errMsg = ev.Error
		}
		mu.Unlock()
		if ev.Type == "done" || ev.Type == "error" {
			once.Do(func() { close(doneCh) })
		}
	})
	if !orch.Status().HasAgy {
		t.Fatalf("expected host agy CLI detected")
	}

	turnID, err := orch.StartChat(ai.ChatRequest{
		FilePath:   "smoke.tymp",
		Prompt:     "Reply with OK only. Do not call any tools.",
		Model:      "gemini-4-neon-low",
		Effort:     "low",
		Permission: ai.PermPlan,
	})
	if err != nil {
		t.Fatalf("StartChat failed: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(60 * time.Second):
		orch.KillTurn(turnID, "smoke-timeout")
		t.Fatalf("timed out waiting for live agy turn %s", turnID)
	}

	mu.Lock()
	defer mu.Unlock()
	if errMsg != "" {
		t.Fatalf("live agy returned error: %s", errMsg)
	}
	if confirmedModel != "gemini-4-neon-low" {
		t.Fatalf("expected runtime-confirmed model=gemini-4-neon-low, got %q (delta=%q)", confirmedModel, delta.String())
	}
	if strings.TrimSpace(delta.String()) == "" {
		t.Fatalf("expected non-empty streamed response text")
	}
	t.Logf("LIVE AGY OK: turn=%s model=%s delta=%q", turnID, confirmedModel, strings.TrimSpace(delta.String()))
}

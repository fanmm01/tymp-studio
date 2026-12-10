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

// TestLiveAgy15McpToolCallSmoke exercises Orchestrator.StartChat with a real Tymp MCP server binary
// and real host `agy 1.5+`, verifying both `--settings` MCP allowlisting (zero permission denial)
// and `--effort` omission for suffixed models (`gemini-4-neon-low`).
// Skipped unless TYMP_LIVE_AGY_SMOKE=1 and dist/tymp-studio-server(.exe) exists.
func TestLiveAgy15McpToolCallSmoke(t *testing.T) {
	if os.Getenv("TYMP_LIVE_AGY_SMOKE") != "1" {
		t.Skip("set TYMP_LIVE_AGY_SMOKE=1 to run live agy MCP smoke test")
	}
	exeName := "tymp-studio-server"
	if filepath.Separator == '\\' {
		exeName += ".exe"
	}
	serverExe, err := filepath.Abs(filepath.Join("..", "..", "dist", exeName))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(serverExe); err != nil {
		t.Skipf("real server binary %s not built yet: %v", serverExe, err)
	}

	ws := t.TempDir()
	score := "MCP Smoke Waltz by Tester\ninstruments:PNO\n#timestamp:|||   .   .   \n{ |3/4 |=G |vb96 }||\nmelody >4  ||5   3   1   \n}          ||\n"
	if err := os.WriteFile(filepath.Join(ws, "waltz.tymp"), []byte(score), 0o644); err != nil {
		t.Fatal(err)
	}
	store, err := workspace.NewStore(ws)
	if err != nil {
		t.Fatal(err)
	}
	eng := engine.New(filepath.Join("..", "..", "core"))
	defer eng.Close()

	var (
		mu        sync.Mutex
		delta     strings.Builder
		toolCalls []string
		toolErrs  []string
		errMsg    string
		doneCh    = make(chan struct{})
		once      sync.Once
	)
	orch := ai.NewOrchestrator(ai.Config{
		SelfExePath: serverExe,
	}, store, eng, func(ev ai.StreamEvent) {
		mu.Lock()
		switch ev.Type {
		case "delta":
			delta.WriteString(ev.Text)
		case "tool_call":
			if ev.ToolName != "" {
				toolCalls = append(toolCalls, ev.ToolName)
			}
		case "tool_result":
			if ev.Error != "" {
				toolErrs = append(toolErrs, ev.ToolName+": "+ev.Error)
			}
		case "error":
			errMsg = ev.Error
		}
		mu.Unlock()
		if ev.Type == "done" || ev.Type == "error" {
			once.Do(func() { close(doneCh) })
		}
	})

	turnID, err := orch.StartChat(ai.ChatRequest{
		FilePath:   "waltz.tymp",
		Prompt:     "Call tymp_get_score_summary on waltz.tymp and reply with only the score title and meter (e.g. MCP Smoke Waltz 3/4).",
		Model:      "gemini-4-neon-low",
		Effort:     "medium", // intentionally conflicting — BuildAgyArgs must omit --effort automatically!
		Permission: ai.PermPlan,
	})
	if err != nil {
		t.Fatalf("StartChat failed: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(75 * time.Second):
		orch.KillTurn(turnID, "mcp-smoke-timeout")
		t.Fatalf("timed out waiting for live agy MCP turn %s", turnID)
	}

	mu.Lock()
	defer mu.Unlock()
	if errMsg != "" {
		t.Fatalf("live agy MCP turn returned error: %s (toolErrs=%v)", errMsg, toolErrs)
	}
	if len(toolErrs) > 0 {
		t.Fatalf("unexpected tool errors during live agy MCP turn: %v", toolErrs)
	}
	sawSummary := false
	for _, tn := range toolCalls {
		if tn == "tymp_get_score_summary" {
			sawSummary = true
		}
	}
	if !sawSummary {
		t.Fatalf("expected tymp_get_score_summary to be invoked via MCP allowlist, toolCalls=%v delta=%q", toolCalls, delta.String())
	}
	if strings.TrimSpace(delta.String()) == "" {
		t.Fatalf("expected non-empty reply after MCP tool execution")
	}
	t.Logf("LIVE AGY MCP OK: tools=%v delta=%q", toolCalls, strings.TrimSpace(delta.String()))
}

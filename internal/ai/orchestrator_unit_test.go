package ai_test

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/workspace"
)

func TestModelHasEffortSuffixAndBuildAgyArgs(t *testing.T) {
	// Isolate HOME/USERPROFILE so host's real settings.json default model does not affect BuildAgyArgs.
	emptyHome := t.TempDir()
	t.Setenv("HOME", emptyHome)
	t.Setenv("USERPROFILE", emptyHome)

	for _, m := range []string{
		"gemini-4-neon-none",
		"gemini-4-neon-low",
		"gemini-4-neon-medium",
		"gemini-4-neon-high",
		"gemini-4-neon-xhigh",
		"claude-sonnet-5-5-max",
		"GEMINI-4-NEON-XHIGH",
	} {
		if !ai.ModelHasEffortSuffix(m) {
			t.Fatalf("expected ModelHasEffortSuffix(%q)=true", m)
		}
		for _, eff := range []string{"", "medium", "high"} {
			args, err := ai.BuildAgyArgs(ai.ChatRequest{
				Model:      m,
				Effort:     eff,
				Permission: ai.PermPlan,
			}, ai.Config{}, "/tmp/session_settings.json")
			if err != nil {
				t.Fatalf("BuildAgyArgs(%q, effort=%q) failed: %v", m, eff, err)
			}
			joined := strings.Join(args, " ")
			if strings.Contains(joined, "--effort") {
				t.Fatalf("expected --effort omitted for suffixed model %q (effort=%q), got args: %v", m, eff, args)
			}
			if !strings.Contains(joined, "--settings /tmp/session_settings.json") {
				t.Fatalf("expected --settings path passed, got args: %v", args)
			}
		}
	}

	// Default model from settings.json with effort suffix MUST also suppress --effort when req.Model == ""
	cfgDir := filepath.Join(emptyHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, "settings.json"), []byte(`{"model":"gemini-4-neon-xhigh"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	defArgs, err := ai.BuildAgyArgs(ai.ChatRequest{
		Model:      "",
		Effort:     "medium",
		Permission: ai.PermPatchReview,
	}, ai.Config{}, "")
	if err != nil {
		t.Fatalf("BuildAgyArgs with suffixed default model failed: %v", err)
	}
	if strings.Contains(strings.Join(defArgs, " "), "--effort") {
		t.Fatalf("expected --effort omitted when default settings model has suffix, got args: %v", defArgs)
	}
	_ = os.Remove(filepath.Join(cfgDir, "settings.json"))

	for _, m := range []string{"", "gemini-3-pro", "claude-sonnet-5"} {
		if ai.ModelHasEffortSuffix(m) {
			t.Fatalf("expected ModelHasEffortSuffix(%q)=false", m)
		}
		args, err := ai.BuildAgyArgs(ai.ChatRequest{
			Model:      m,
			Effort:     "high",
			Permission: ai.PermPatchReview,
		}, ai.Config{}, "")
		if err != nil {
			t.Fatalf("BuildAgyArgs(%q) failed: %v", m, err)
		}
		joined := strings.Join(args, " ")
		if !strings.Contains(joined, "--effort high") {
			t.Fatalf("expected --effort high for non-suffixed model %q, got args: %v", m, args)
		}
	}
}

func writeScriptAgy(t *testing.T, dir, name string, jsonLines []string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		p := filepath.Join(dir, name+".cmd")
		var sb strings.Builder
		sb.WriteString("@echo off\r\n")
		for _, ln := range jsonLines {
			sb.WriteString("echo " + ln + "\r\n")
		}
		if err := os.WriteFile(p, []byte(sb.String()), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	p := filepath.Join(dir, name+".sh")
	var sb strings.Builder
	sb.WriteString("#!/bin/sh\ncat > /dev/null\n")
	for _, ln := range jsonLines {
		sb.WriteString("printf '%s\\n' '" + strings.ReplaceAll(ln, "'", "'\\''") + "'\n")
	}
	if err := os.WriteFile(p, []byte(sb.String()), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestOrchestratorMcpToolExpansionErrorAndArtifactAllowlist(t *testing.T) {
	ws := t.TempDir()
	brainBase := t.TempDir()
	convID := "conv-plan-123"
	convDir := filepath.Join(brainBase, convID)
	if err := os.MkdirAll(filepath.Join(convDir, ".system_generated"), 0o700); err != nil {
		t.Fatal(err)
	}
	planPath := filepath.Join(convDir, "implementation_plan.md")
	planBody := "# 和弦与钢琴织体方案\n\n- 声部 1：主唱保持原旋律\n- 声部 2：加入分解和弦\n"
	if err := os.WriteFile(planPath, []byte(planBody), 0o644); err != nil {
		t.Fatal(err)
	}
	// Hidden transcript file inside .system_generated MUST NEVER be registered
	if err := os.WriteFile(filepath.Join(convDir, ".system_generated", "secret.md"), []byte("internal"), 0o600); err != nil {
		t.Fatal(err)
	}
	// File outside conversation directory MUST NEVER be registered
	outsidePath := filepath.Join(brainBase, "outside.md")
	if err := os.WriteFile(outsidePath, []byte("outside secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Oversized file (>512 KiB) MUST be rejected
	hugePath := filepath.Join(convDir, "huge.md")
	if err := os.WriteFile(hugePath, []byte(strings.Repeat("x", 600*1024)), 0o644); err != nil {
		t.Fatal(err)
	}

	score := "Plan Test by Author\ninstruments:PNO\n#timestamp:|||   .   .   .   \n{ |4/4 |=C |vb120 }||\nmelody >4  ||1   2   3   4   \n}          ||\n"
	if err := os.WriteFile(filepath.Join(ws, "test.tymp"), []byte(score), 0o644); err != nil {
		t.Fatal(err)
	}

	store, err := workspace.NewStore(ws)
	if err != nil {
		t.Fatal(err)
	}
	eng := engine.New("")
	defer eng.Close()

	// 1) MCP tool expansion (`call_mcp_tool` -> `tymp_get_score_summary`) + artifact allowlist capture
	binDir := t.TempDir()
	// Also test write_file targeting outsidePath -> must NOT be registered!
	mockOk := writeScriptAgy(t, binDir, "mock_plan_ok", []string{
		`{"event":"init","conversation_id":"` + convID + `","init":{"model":"gemini-4-neon-xhigh"}}`,
		`{"event":"step_update","step_update":{"conversation_id":"` + convID + `","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"tymp-studio-mcp_tymp","ToolName":"tymp_get_score_summary"}}}}`,
		`{"event":"step_update","step_update":{"conversation_id":"` + convID + `","step_index":1,"state":"DONE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ToolName":"tymp_get_score_summary"},"output":"ok"}}}`,
		`{"event":"step_update","step_update":{"conversation_id":"` + convID + `","step_index":2,"state":"DONE","step_type":"tool","tool_name":"write_file","tool_info":{"name":"write_file","parameters":{"Path":"` + strings.ReplaceAll(outsidePath, `\`, `\\`) + `"}}}}`,
		`{"event":"step_update","step_update":{"conversation_id":"` + convID + `","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"已生成编曲方案 [implementation_plan.md](file:///tmp/implementation_plan.md)"}}`,
		`{"event":"result","result":{"conversation_id":"` + convID + `","status":"SUCCESS"}}`,
	})

	var (
		mu     sync.Mutex
		events []ai.StreamEvent
		doneCh = make(chan struct{})
		once   sync.Once
	)
	orch := ai.NewOrchestrator(ai.Config{
		AgyPath:      mockOk,
		SelfExePath:  "", // skip spawning test binary as MCP
		BrainBaseDir: brainBase,
	}, store, eng, func(ev ai.StreamEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
		if ev.Type == "done" || ev.Type == "error" {
			once.Do(func() { close(doneCh) })
		}
	})

	if _, err := orch.StartChat(ai.ChatRequest{
		FilePath:   "test.tymp",
		Prompt:     "请出方案",
		Model:      "gemini-4-neon-xhigh",
		Permission: ai.PermPlan,
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for mock plan turn")
	}

	mu.Lock()
	var seenTool string
	var arts []*ai.ArtifactInfo
	for _, ev := range events {
		if ev.Type == "tool_call" && ev.ToolName == "tymp_get_score_summary" {
			seenTool = ev.ToolName
		}
		if ev.Type == "artifact" && ev.Artifact != nil {
			arts = append(arts, ev.Artifact)
		}
	}
	mu.Unlock()

	if seenTool != "tymp_get_score_summary" {
		t.Fatalf("expected call_mcp_tool expanded to tymp_get_score_summary, events=%+v", events)
	}
	if len(arts) != 1 || arts[0].Name != "implementation_plan.md" || arts[0].Title != "和弦与钢琴织体方案" || arts[0].Kind != "plan" {
		t.Fatalf("expected exactly 1 allowlisted plan artifact (excluding outside/hidden/huge), got %+v", arts)
	}
	content, err := orch.GetArtifact(arts[0].ID)
	if err != nil || content.Content != planBody {
		t.Fatalf("GetArtifact failed: err=%v content=%+v", err, content)
	}
	if _, err := orch.GetArtifact("art_nonexistent"); err != ai.ErrArtifactNotFound {
		t.Fatalf("expected ErrArtifactNotFound for unknown artifact id, got %v", err)
	}

	// 2) Tool ERROR with zero assistant text MUST emit terminal error (never silent blank bubble!)
	mockErr := writeScriptAgy(t, binDir, "mock_tool_err", []string{
		`{"event":"init","conversation_id":"conv-err-1","init":{"model":"gemini-4-neon-xhigh"}}`,
		`{"event":"step_update","step_update":{"conversation_id":"conv-err-1","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ToolName":"tymp_get_score_summary"}}}}`,
		`{"event":"step_update","step_update":{"conversation_id":"conv-err-1","step_index":1,"state":"ERROR","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ToolName":"tymp_get_score_summary"},"error":"permission check failed: user denied"}}}`,
		`{"event":"result","result":{"conversation_id":"conv-err-1","status":"SUCCESS"}}`,
	})
	var (
		errMu     sync.Mutex
		errEvents []ai.StreamEvent
		errDone   = make(chan struct{})
		errOnce   sync.Once
	)
	orchErr := ai.NewOrchestrator(ai.Config{
		AgyPath:      mockErr,
		SelfExePath:  "",
		BrainBaseDir: brainBase,
	}, store, eng, func(ev ai.StreamEvent) {
		errMu.Lock()
		errEvents = append(errEvents, ev)
		errMu.Unlock()
		if ev.Type == "done" || ev.Type == "error" {
			errOnce.Do(func() { close(errDone) })
		}
	})
	if _, err := orchErr.StartChat(ai.ChatRequest{
		FilePath:   "test.tymp",
		Prompt:     "读谱",
		Permission: ai.PermPlan,
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-errDone:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for tool-error turn")
	}
	errMu.Lock()
	sawToolErr := false
	sawTerminalErr := false
	sawDone := false
	for _, ev := range errEvents {
		if ev.Type == "tool_result" && ev.ToolName == "tymp_get_score_summary" && strings.Contains(ev.Error, "permission check failed") {
			sawToolErr = true
		}
		if ev.Type == "error" && strings.Contains(ev.Error, "permission check failed") {
			sawTerminalErr = true
		}
		if ev.Type == "done" {
			sawDone = true
		}
	}
	errMu.Unlock()
	if !sawToolErr || !sawTerminalErr || sawDone {
		t.Fatalf("expected tool_result error + terminal error (and no done), sawToolErr=%v sawTerminalErr=%v sawDone=%v events=%+v",
			sawToolErr, sawTerminalErr, sawDone, errEvents)
	}
}

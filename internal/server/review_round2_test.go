package server_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/server"
)

func loginBearer(t *testing.T, baseURL, pass string) string {
	t.Helper()
	res, err := http.Post(baseURL+"/api/v1/auth/login", "application/json", bytes.NewBufferString(`{"secret":"`+pass+`","mode":"token"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var p struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(res.Body).Decode(&p); err != nil || p.Token == "" {
		t.Fatalf("login failed status=%d err=%v", res.StatusCode, err)
	}
	return p.Token
}

func TestCreateOnlyPutAndConditionalDelete(t *testing.T) {
	const pass = "sync-secret-456"
	_, ts, ws := newAuthedMobileServer(t, pass, []string{"capacitor://localhost"})
	tok := loginBearer(t, ts.URL, pass)

	// CORS preflight exposes If-None-Match (#1)
	reqOpt, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/v1/file", nil)
	reqOpt.Header.Set("Origin", "capacitor://localhost")
	resOpt, err := http.DefaultClient.Do(reqOpt)
	if err != nil {
		t.Fatal(err)
	}
	resOpt.Body.Close()
	if !strings.Contains(resOpt.Header.Get("Access-Control-Allow-Headers"), "If-None-Match") {
		t.Fatalf("missing If-None-Match in Access-Control-Allow-Headers: %q", resOpt.Header.Get("Access-Control-Allow-Headers"))
	}

	origBody := "Original Title by Author\ninstruments:PNO\n"
	// 1. Atomic create-only PUT creates new file
	put1, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/file", bytes.NewBufferString(
		`{"path":"dup.tymp","content":`+mustJSON(origBody)+`,"reason":"new","createOnly":true}`,
	))
	put1.Header.Set("Authorization", "Bearer "+tok)
	put1.Header.Set("Content-Type", "application/json")
	put1.Header.Set("If-None-Match", "*")
	r1, err := http.DefaultClient.Do(put1)
	if err != nil {
		t.Fatal(err)
	}
	var p1 struct {
		OK     bool   `json:"ok"`
		SHA256 string `json:"sha256"`
	}
	_ = json.NewDecoder(r1.Body).Decode(&p1)
	r1.Body.Close()
	if r1.StatusCode != 200 || !p1.OK || p1.SHA256 == "" {
		t.Fatalf("initial createOnly PUT failed: status=%d payload=%+v", r1.StatusCode, p1)
	}

	// 2. Second create-only PUT MUST return 409 file_exists and NEVER overwrite original!
	put2, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/file", bytes.NewBufferString(
		`{"path":"dup.tymp","content":"OVERWRITTEN TEMPLATE\n","reason":"new","createOnly":true}`,
	))
	put2.Header.Set("Authorization", "Bearer "+tok)
	put2.Header.Set("Content-Type", "application/json")
	put2.Header.Set("If-None-Match", "*")
	r2, err := http.DefaultClient.Do(put2)
	if err != nil {
		t.Fatal(err)
	}
	var p2 map[string]any
	_ = json.NewDecoder(r2.Body).Decode(&p2)
	r2.Body.Close()
	if r2.StatusCode != http.StatusConflict || p2["code"] != "file_exists" || p2["currentSha256"] != p1.SHA256 {
		t.Fatalf("expected 409 file_exists with currentSha256=%s, got status=%d payload=%v", p1.SHA256, r2.StatusCode, p2)
	}
	diskBytes, err := os.ReadFile(filepath.Join(ws, "dup.tymp"))
	if err != nil || string(diskBytes) != origBody {
		t.Fatalf("original file overwritten! got %q (err=%v)", string(diskBytes), err)
	}

	// 3. Also test If-None-Match: * alone (without createOnly body flag)
	put3, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/file", bytes.NewBufferString(
		`{"path":"dup.tymp","content":"OVERWRITTEN 2\n","reason":"new"}`,
	))
	put3.Header.Set("Authorization", "Bearer "+tok)
	put3.Header.Set("Content-Type", "application/json")
	put3.Header.Set("If-None-Match", "*")
	r3, err := http.DefaultClient.Do(put3)
	if err != nil {
		t.Fatal(err)
	}
	r3.Body.Close()
	if r3.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for If-None-Match: *, got %d", r3.StatusCode)
	}

	// 4. Conditional DELETE with mismatched If-Match returns 409 and keeps file (#6)
	delBad, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/file?path=dup.tymp", nil)
	delBad.Header.Set("Authorization", "Bearer "+tok)
	delBad.Header.Set("If-Match", `"deadbeef"`)
	rdb, err := http.DefaultClient.Do(delBad)
	if err != nil {
		t.Fatal(err)
	}
	rdb.Body.Close()
	if rdb.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for stale DELETE If-Match, got %d", rdb.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(ws, "dup.tymp")); err != nil {
		t.Fatalf("file deleted despite 409 mismatch: %v", err)
	}

	// 5. Conditional DELETE with matching If-Match removes file
	delOk, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/file?path=dup.tymp", nil)
	delOk.Header.Set("Authorization", "Bearer "+tok)
	delOk.Header.Set("If-Match", `"`+p1.SHA256+`"`)
	rdo, err := http.DefaultClient.Do(delOk)
	if err != nil {
		t.Fatal(err)
	}
	rdo.Body.Close()
	if rdo.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for matching DELETE If-Match, got %d", rdo.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(ws, "dup.tymp")); !os.IsNotExist(err) {
		t.Fatalf("expected dup.tymp removed, err=%v", err)
	}

	// 6. Repeating conditional DELETE on already-deleted file is idempotent 200 { alreadyDeleted: true }
	delAgain, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/file?path=dup.tymp&expectedSha256="+p1.SHA256, nil)
	delAgain.Header.Set("Authorization", "Bearer "+tok)
	rda, err := http.DefaultClient.Do(delAgain)
	if err != nil {
		t.Fatal(err)
	}
	var pda map[string]any
	_ = json.NewDecoder(rda.Body).Decode(&pda)
	rda.Body.Close()
	if rda.StatusCode != http.StatusOK || pda["alreadyDeleted"] != true {
		t.Fatalf("expected idempotent 200 alreadyDeleted=true, got status=%d payload=%v", rda.StatusCode, pda)
	}
}

func writeMockAgyCLI(t *testing.T, dir, name, stdinDumpPath string, lines []string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		p := filepath.Join(dir, name+".cmd")
		var sb strings.Builder
		sb.WriteString("@echo off\r\n")
		sb.WriteString("setlocal enabledelayedexpansion\r\n")
		if stdinDumpPath != "" {
			sb.WriteString("more > \"" + stdinDumpPath + "\"\r\n")
		}
		for _, ln := range lines {
			sb.WriteString("echo " + ln + "\r\n")
		}
		if err := os.WriteFile(p, []byte(sb.String()), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	p := filepath.Join(dir, name+".sh")
	var sb strings.Builder
	sb.WriteString("#!/bin/sh\n")
	if stdinDumpPath != "" {
		sb.WriteString("cat > '" + stdinDumpPath + "'\n")
	} else {
		sb.WriteString("cat > /dev/null\n")
	}
	for _, ln := range lines {
		sb.WriteString("printf '%s\\n' '" + ln + "'\n")
	}
	if err := os.WriteFile(p, []byte(sb.String()), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestAIModelTruthEmbeddedPromptAndDraftEndpoint(t *testing.T) {
	ws := t.TempDir()
	binDir := t.TempDir()
	coreDir, err := filepath.Abs(filepath.Join("..", "..", "core"))
	if err != nil {
		t.Fatal(err)
	}
	diskScore := "Disk Song by Author\ninstruments:PNO\n#timestamp:||| . . . |\n{ |4/4 |=C |vb120||\nmelody >4  ||1 2 3 4 |\n}          ||\n"
	draftScore := "Draft Song by Author\ninstruments:PNO\n#timestamp:||| . . . |\n{ |4/4 |=C |vb120||\nmelody >4  ||5 5 6 5 |\n}          ||\n"
	if err := os.WriteFile(filepath.Join(ws, "live.tymp"), []byte(diskScore), 0o644); err != nil {
		t.Fatal(err)
	}

	stdinNoModel := filepath.Join(binDir, "stdin_nomodel.txt")
	mockNoModel := writeMockAgyCLI(t, binDir, "mock_agy_nomodel", stdinNoModel, []string{
		`{"type":"assistant","message":{"content":[{"type":"text","text":"hello without model"}]}}`,
	})
	mockWithModel := writeMockAgyCLI(t, binDir, "mock_agy_withmodel", "", []string{
		`{"type":"init","model":"claude-sonnet-5-5-high","session_id":"conv-1"}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"hello with model"}]}}`,
	})

	// Helper to spin up Service + HTTP with given mock agy path
	runCase := func(agyPath, reqModel string) (*ai.TurnRecord, ai.Status, []ai.AuditRecord, *app.Service, *httptest.Server) {
		hash, _ := auth.HashPassword("p")
		svc, err := app.NewService(app.Options{
			WorkspaceDir: ws,
			CoreDir:      coreDir,
			IsDesktop:    false,
			AgyPath:      agyPath,
			AuthConfig:   auth.Config{Enabled: true, PasswordHash: hash},
		})
		if err != nil {
			t.Fatal(err)
		}
		hs := server.New(svc, nil)
		ts := httptest.NewServer(hs.Handler())

		doneCh := make(chan ai.StreamEvent, 4)
		var once sync.Once
		unsub := svc.Subscribe(func(ev app.Event) {
			if ev.Topic != "ai" {
				return
			}
			if se, ok := ev.Data.(ai.StreamEvent); ok && (se.Type == "done" || se.Type == "error") {
				once.Do(func() { doneCh <- se })
			}
		})
		defer unsub()

		turnID, err := svc.AI.StartChat(ai.ChatRequest{
			FilePath:    "live.tymp",
			CurrentText: draftScore,
			Prompt:      "请检查和声",
			Model:       reqModel,
			Permission:  ai.PermPatchReview,
		})
		if err != nil {
			t.Fatalf("StartChat failed: %v", err)
		}
		select {
		case ev := <-doneCh:
			if ev.Type == "error" {
				t.Fatalf("unexpected error stream event: %s", ev.Error)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("timed out waiting for mock agy turn %s", turnID)
		}

		var found *ai.TurnRecord
		for _, tr := range svc.AI.ListTurns() {
			if tr.TurnID == turnID {
				found = tr
				break
			}
		}
		if found == nil {
			t.Fatalf("turn %s not found", turnID)
		}
		auditRaw, _ := os.ReadFile(filepath.Join(ws, ".tymp-audit.jsonl"))
		var audits []ai.AuditRecord
		for _, ln := range strings.Split(strings.TrimSpace(string(auditRaw)), "\n") {
			if ln == "" {
				continue
			}
			var rec ai.AuditRecord
			if json.Unmarshal([]byte(ln), &rec) == nil && rec.TurnID == turnID {
				audits = append(audits, rec)
			}
		}
		return found, svc.AI.Status(), audits, svc, ts
	}

	// Case A: Stream reports NO model -> Model & LastUsedModel MUST stay empty (never copy requestedModel!) (#10)
	trA, stA, audA, svcA, tsA := runCase(mockNoModel, "gemini-4-neon-high")
	defer func() { tsA.Close(); svcA.Close() }()
	if trA.RequestedModel != "gemini-4-neon-high" {
		t.Fatalf("expected RequestedModel=gemini-4-neon-high, got %q", trA.RequestedModel)
	}
	if trA.Model != "" {
		t.Fatalf("expected unconfirmed runtime Model=\"\", got %q", trA.Model)
	}
	if stA.LastUsedModel != "" {
		t.Fatalf("expected Status.LastUsedModel=\"\", got %q", stA.LastUsedModel)
	}
	if len(audA) != 1 || audA[0].RequestedModel != "gemini-4-neon-high" || audA[0].Model != "" {
		t.Fatalf("unexpected audit record for unconfirmed model: %+v", audA)
	}
	if !trA.HasUnsavedDraft {
		t.Fatalf("expected HasUnsavedDraft=true when CurrentText differs from disk")
	}

	// Verify /internal/ai/draft enforces X-Tymp-Internal-Token and serves live draft
	rNoTok, err := http.Get(tsA.URL + "/internal/ai/draft?turnId=" + trA.TurnID)
	if err != nil {
		t.Fatal(err)
	}
	rNoTok.Body.Close()
	if rNoTok.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without internal token, got %d", rNoTok.StatusCode)
	}
	reqDraft, _ := http.NewRequest(http.MethodGet, tsA.URL+"/internal/ai/draft?turnId="+trA.TurnID, nil)
	reqDraft.Header.Set("X-Tymp-Internal-Token", svcA.AI.InternalToken())
	rDraft, err := http.DefaultClient.Do(reqDraft)
	if err != nil {
		t.Fatal(err)
	}
	bodyDraft, _ := io.ReadAll(rDraft.Body)
	rDraft.Body.Close()
	if rDraft.StatusCode != 200 {
		t.Fatalf("expected 200 on /internal/ai/draft, got %d: %s", rDraft.StatusCode, string(bodyDraft))
	}
	var dp ai.TurnDraft
	if err := json.Unmarshal(bodyDraft, &dp); err != nil {
		t.Fatal(err)
	}
	if !dp.HasUnsavedDraft || dp.Content != draftScore || dp.DiskSHA256 == "" {
		t.Fatalf("unexpected draft payload: %+v", dp)
	}

	// Verify embedded arranging skill prompt + unsaved draft notice were sent to agy stdin
	promptBytes, err := os.ReadFile(stdinNoModel)
	if err != nil {
		t.Fatalf("read mock stdin dump: %v", err)
	}
	var inObj struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(promptBytes), &inObj); err == nil && inObj.Message.Content != "" {
		content := inObj.Message.Content
		for _, want := range []string{"docs_rule.md", "tymp_get_rule", "tymp_validate", "tymp_patch_lines", "增三和弦", "存在未保存编辑"} {
			if !strings.Contains(content, want) {
				t.Fatalf("expected embedded arranging prompt to contain %q", want)
			}
		}
	}

	// Case B: Stream reports runtime model -> Model, LastUsedModel & audit record reflect it
	trB, stB, audB, svcB, tsB := runCase(mockWithModel, "gemini-4-neon-high")
	defer func() { tsB.Close(); svcB.Close() }()
	if trB.Model != "claude-sonnet-5-5-high" || stB.LastUsedModel != "claude-sonnet-5-5-high" {
		t.Fatalf("expected runtime model claude-sonnet-5-5-high, got turn=%q status=%q", trB.Model, stB.LastUsedModel)
	}
	if len(audB) != 1 || audB[0].Model != "claude-sonnet-5-5-high" || audB[0].RequestedModel != "gemini-4-neon-high" {
		t.Fatalf("unexpected audit record for runtime-confirmed model: %+v", audB)
	}
}

func mustJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

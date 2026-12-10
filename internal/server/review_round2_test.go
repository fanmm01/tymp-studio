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
		if stdinDumpPath != "" {
			sb.WriteString("powershell -NoProfile -Command \"$in=[Console]::OpenStandardInput(); $out=[IO.File]::Create('" + strings.ReplaceAll(stdinDumpPath, "'", "''") + "'); $in.CopyTo($out); $out.Close()\"\r\n")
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

	// Verify embedded arranging skill prompt + unsaved draft notice + agy 1.5 `"event":"user"` envelope sent to stdin
	promptBytes, err := os.ReadFile(stdinNoModel)
	if err != nil {
		t.Fatalf("read mock stdin dump: %v", err)
	}
	var inObj struct {
		Event   string `json:"event"`
		Message struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(promptBytes), &inObj); err != nil {
		t.Fatalf("expected valid NDJSON stdin payload, got err=%v raw=%q", err, string(promptBytes))
	}
	if inObj.Event != "user" || inObj.Message.Role != "user" {
		t.Fatalf("expected agy 1.5 event=user & role=user, got %+v", inObj)
	}
	content := inObj.Message.Content
	for _, want := range []string{"docs_rule.md", "tymp_get_rule", "tymp_validate", "tymp_patch_lines", "增三和弦", "存在未保存编辑"} {
		if !strings.Contains(content, want) {
			t.Fatalf("expected embedded arranging prompt to contain %q", want)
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

func TestAgy15StreamJsonProtocolAndRecheck(t *testing.T) {
	ws := t.TempDir()
	binDir := t.TempDir()
	coreDir, err := filepath.Abs(filepath.Join("..", "..", "core"))
	if err != nil {
		t.Fatal(err)
	}
	score := "Stream Test by Author\ninstruments:PNO\n#timestamp:||| . . . |\n{ |4/4 |=C |vb120||\nmelody >4  ||1 2 3 4 |\n}          ||\n"
	if err := os.WriteFile(filepath.Join(ws, "stream.tymp"), []byte(score), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1) Real agy 1.5.27 event schema: init.model + step_update (user_input, tool ACTIVE/DONE, agent_response text_delta) + result SUCCESS
	mockV15 := writeMockAgyCLI(t, binDir, "mock_agy_v15", "", []string{
		`{"event":"init","conversation_id":"conv-v15-1","init":{"model":"gemini-4-neon-xhigh","cwd":"."}}`,
		`{"event":"step_update","step_update":{"conversation_id":"conv-v15-1","step_index":0,"state":"DONE","step_type":"user_input"}}`,
		`{"event":"step_update","step_update":{"conversation_id":"conv-v15-1","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"tymp_validate","tool_info":{"name":"tymp_validate","parameters":{"path":"stream.tymp"}}}}`,
		`{"event":"step_update","step_update":{"conversation_id":"conv-v15-1","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"tymp_validate"}}`,
		`{"event":"step_update","step_update":{"conversation_id":"conv-v15-1","step_index":1,"state":"DONE","step_type":"tool","tool_name":"tymp_validate"}}`,
		`{"event":"step_update","step_update":{"conversation_id":"conv-v15-1","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hel"}}`,
		`{"event":"step_update","step_update":{"conversation_id":"conv-v15-1","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"lo!"}}`,
		`{"event":"result","result":{"conversation_id":"conv-v15-1","status":"SUCCESS","response":"Hello!"}}`,
	})
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      coreDir,
		IsDesktop:    true,
		AgyPath:      mockV15,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	var (
		evMu    sync.Mutex
		events  []ai.StreamEvent
		doneCh  = make(chan struct{})
		doneOne sync.Once
	)
	unsub := svc.Subscribe(func(ev app.Event) {
		if ev.Topic != "ai" {
			return
		}
		se, ok := ev.Data.(ai.StreamEvent)
		if !ok {
			return
		}
		evMu.Lock()
		events = append(events, se)
		evMu.Unlock()
		if se.Type == "done" || se.Type == "error" {
			doneOne.Do(func() { close(doneCh) })
		}
	})
	defer unsub()

	turnID, err := svc.AI.StartChat(ai.ChatRequest{
		FilePath:   "stream.tymp",
		Prompt:     "test",
		Model:      "gemini-4-neon-xhigh",
		Permission: ai.PermPlan,
	})
	if err != nil {
		t.Fatalf("StartChat failed: %v", err)
	}
	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for agy 1.5 turn %s", turnID)
	}

	var deltaBuf strings.Builder
	toolCalls := 0
	sawConfirmedModel := ""
	sawDone := false
	evMu.Lock()
	for _, e := range events {
		if e.Source != "local" {
			t.Fatalf("expected local source on local orchestrator event, got %q", e.Source)
		}
		if e.Model != "" {
			sawConfirmedModel = e.Model
		}
		switch e.Type {
		case "delta":
			deltaBuf.WriteString(e.Text)
		case "tool_call":
			toolCalls++
		case "error":
			t.Fatalf("unexpected error event: %+v", e)
		case "done":
			sawDone = true
		}
	}
	evMu.Unlock()
	if !sawDone {
		t.Fatalf("expected done event")
	}
	// Must NOT duplicate response text when text_delta already streamed!
	if deltaBuf.String() != "Hello!" {
		t.Fatalf("expected non-duplicated delta 'Hello!', got %q", deltaBuf.String())
	}
	// Duplicate ACTIVE step_update on step_index=1 must emit only ONE tool_call!
	if toolCalls != 1 {
		t.Fatalf("expected 1 deduped tool_call, got %d", toolCalls)
	}
	if sawConfirmedModel != "gemini-4-neon-xhigh" || svc.AI.Status().LastUsedModel != "gemini-4-neon-xhigh" {
		t.Fatalf("expected init.model=gemini-4-neon-xhigh, got stream=%q status=%q", sawConfirmedModel, svc.AI.Status().LastUsedModel)
	}

	// 2) agy 1.5 ERROR result must emit single error event with real message and NO done event
	mockErr := writeMockAgyCLI(t, binDir, "mock_agy_err", "", []string{
		`{"event":"init","conversation_id":"conv-err","init":{"model":"gemini-4-neon-low"}}`,
		`{"event":"result","result":{"conversation_id":"conv-err","status":"ERROR","error":"quota exceeded"}}`,
	})
	svcErr, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      coreDir,
		IsDesktop:    true,
		AgyPath:      mockErr,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svcErr.Close()

	var errEvents []ai.StreamEvent
	var errMu sync.Mutex
	errDone := make(chan struct{})
	var errOnce sync.Once
	u2 := svcErr.Subscribe(func(ev app.Event) {
		if ev.Topic != "ai" {
			return
		}
		if se, ok := ev.Data.(ai.StreamEvent); ok {
			errMu.Lock()
			errEvents = append(errEvents, se)
			errMu.Unlock()
			if se.Type == "error" || se.Type == "done" {
				errOnce.Do(func() { close(errDone) })
			}
		}
	})
	defer u2()
	if _, err := svcErr.AI.StartChat(ai.ChatRequest{FilePath: "stream.tymp", Prompt: "fail", Permission: ai.PermPlan}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-errDone:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for error turn")
	}
	time.Sleep(150 * time.Millisecond)
	errMu.Lock()
	errCnt, doneCnt := 0, 0
	errText := ""
	for _, e := range errEvents {
		if e.Type == "error" {
			errCnt++
			errText = e.Error
		}
		if e.Type == "done" {
			doneCnt++
		}
	}
	errMu.Unlock()
	if errCnt != 1 || doneCnt != 0 || errText != "quota exceeded" {
		t.Fatalf("expected 1 error ('quota exceeded') and 0 done, got errCnt=%d doneCnt=%d err=%q", errCnt, doneCnt, errText)
	}

	// 3) Dynamic RecheckAgy via GET /api/v1/system?refresh=1 picks up newly installed agy binary
	lateDir := t.TempDir()
	lateBin := filepath.Join(lateDir, "late_agy.cmd")
	if runtime.GOOS != "windows" {
		lateBin = filepath.Join(lateDir, "late_agy.sh")
	}
	t.Setenv("PATH", lateDir)
	t.Setenv("LOCALAPPDATA", lateDir)
	t.Setenv("USERPROFILE", lateDir)
	t.Setenv("HOME", lateDir)

	svcLate, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      coreDir,
		IsDesktop:    true,
		AgyPath:      lateBin, // does not exist yet
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svcLate.Close()
	hsLate := server.New(svcLate, nil)
	tsLate := httptest.NewServer(hsLate.Handler())
	defer tsLate.Close()

	if svcLate.GetSystemInfo().AI.HasAgy {
		t.Fatalf("expected HasAgy=false before binary exists")
	}
	if err := os.WriteFile(lateBin, []byte("echo ok\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	resp, err := http.Get(tsLate.URL + "/api/v1/system?refresh=1")
	if err != nil {
		t.Fatal(err)
	}
	var sysInfo app.SystemInfo
	_ = json.NewDecoder(resp.Body).Decode(&sysInfo)
	resp.Body.Close()
	if !sysInfo.AI.HasAgy || sysInfo.AI.AgyPath != lateBin {
		t.Fatalf("expected GET /api/v1/system?refresh=1 to discover late agy=%q, got %+v", lateBin, sysInfo.AI)
	}

	// 4) Desktop-only unsaved-exit hooks (/api/v1/desktop/dirty & /api/v1/desktop/confirm-close)
	var (
		gotDirty    bool
		gotPath     string
		gotConfirm  bool
	)
	hsLate.SetDesktopCloseHooks(func(dirty bool, path string) {
		gotDirty = dirty
		gotPath = path
	}, func() {
		gotConfirm = true
	})
	rd, err := http.Post(tsLate.URL+"/api/v1/desktop/dirty", "application/json", bytes.NewBufferString(`{"dirty":true,"filePath":"stream.tymp"}`))
	if err != nil {
		t.Fatal(err)
	}
	rd.Body.Close()
	if rd.StatusCode != 200 || !gotDirty || gotPath != "stream.tymp" {
		t.Fatalf("expected desktop dirty hook invoked, status=%d dirty=%v path=%q", rd.StatusCode, gotDirty, gotPath)
	}
	rc, err := http.Post(tsLate.URL+"/api/v1/desktop/confirm-close", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	rc.Body.Close()
	if rc.StatusCode != 200 || !gotConfirm {
		t.Fatalf("expected desktop confirm-close hook invoked, status=%d confirm=%v", rc.StatusCode, gotConfirm)
	}
}

func mustJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

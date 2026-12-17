package syncclient_test

import (
	"bytes"
	"encoding/json"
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
	"tymp-studio/internal/syncclient"
)

func writeMockAgyWithModels(t *testing.T, dir string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		p := filepath.Join(dir, "mock_cloud_agy.cmd")
		script := strings.Join([]string{
			"@echo off",
			"if not \"%1\"==\"models\" goto :chat",
			"echo gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
			"echo claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
			"exit /b 0",
			":chat",
			"set HAS_XHIGH=0",
			"set HAS_EFFORT=0",
			"for %%A in (%*) do (if \"%%~A\"==\"gemini-4-neon-xhigh\" set HAS_XHIGH=1 & if \"%%~A\"==\"--effort\" set HAS_EFFORT=1)",
			"if \"%HAS_XHIGH%\"==\"1\" if \"%HAS_EFFORT%\"==\"1\" (echo invalid model selection: conflicts with --effort 1>&2 & exit /b 1)",
			"echo {\"event\":\"init\",\"conversation_id\":\"cloud-conv-1\",\"init\":{\"model\":\"gemini-4-neon-xhigh\"}}",
			"echo {\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"cloud-conv-1\",\"step_index\":1,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"Cloud \"}}",
			"echo {\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"cloud-conv-1\",\"step_index\":1,\"state\":\"DONE\",\"step_type\":\"agent_response\",\"text_delta\":\"OK!\"}}",
			"echo {\"event\":\"result\",\"result\":{\"conversation_id\":\"cloud-conv-1\",\"status\":\"SUCCESS\",\"response\":\"Cloud OK!\"}}",
		}, "\r\n") + "\r\n"
		if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	p := filepath.Join(dir, "mock_cloud_agy.sh")
	script := `#!/bin/sh
if [ "$1" = "models" ]; then
  printf 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n'
  printf 'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n'
  exit 0
fi
cat > /dev/null
HAS_XHIGH=0
HAS_EFFORT=0
for arg in "$@"; do
  if [ "$arg" = "gemini-4-neon-xhigh" ]; then HAS_XHIGH=1; fi
  if [ "$arg" = "--effort" ]; then HAS_EFFORT=1; fi
done
if [ "$HAS_XHIGH" = "1" ] && [ "$HAS_EFFORT" = "1" ]; then
  echo "invalid model selection: conflicts with --effort" >&2
  exit 1
fi
printf '%s\n' '{"event":"init","conversation_id":"cloud-conv-1","init":{"model":"gemini-4-neon-xhigh"}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"cloud-conv-1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Cloud "}}'
printf '%s\n' '{"event":"step_update","step_update":{"conversation_id":"cloud-conv-1","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"OK!"}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"cloud-conv-1","status":"SUCCESS","response":"Cloud OK!"}}'
`
	if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestDesktopLocalVsCloudAgyProxyAndProposalSync(t *testing.T) {
	coreDir := strings.TrimSpace(os.Getenv("TYMP_CORE_DIR"))
	if coreDir == "" {
		var err error
		coreDir, err = filepath.Abs(filepath.Join("..", "..", "core"))
		if err != nil {
			t.Fatal(err)
		}
	}
	binDir := t.TempDir()
	mockAgy := writeMockAgyWithModels(t, binDir)

	// 1. Start a real remote tymp-server with accounts + invite code + mock agy
	remoteWs := t.TempDir()
	hash, err := auth.HashPassword("admin-secret-999")
	if err != nil {
		t.Fatal(err)
	}
	const inviteToken = "INVITE-AI-2026"
	remoteSvc, err := app.NewService(app.Options{
		WorkspaceDir: remoteWs,
		CoreDir:      coreDir,
		IsDesktop:    false,
		AgyPath:      mockAgy,
		AuthConfig: auth.Config{
			Enabled:            true,
			PasswordHash:       hash,
			APITokenSHA256:     ai.SHA256Hex("admin-static-tok-test"),
			AIInviteCodeSHA256: ai.SHA256Hex(inviteToken),
			AllowRegister:      true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer remoteSvc.Close()
	remoteHTTP := server.New(remoteSvc, nil)
	defer remoteHTTP.Close()
	remoteTS := httptest.NewServer(remoteHTTP.Handler())
	defer remoteTS.Close()

	// 2. Start a Desktop Service WITHOUT local agy (isolate PATH/LOCALAPPDATA so local agy is NOT detected)
	emptyDir := t.TempDir()
	t.Setenv("PATH", emptyDir)
	t.Setenv("LOCALAPPDATA", emptyDir)
	t.Setenv("USERPROFILE", emptyDir)
	t.Setenv("HOME", emptyDir)

	desktopWs := t.TempDir()
	origScore := "Desktop Song by Author\ninstruments:PNO\n#timestamp:||| . . . |\n{ |4/4 |=C |vb120||\nmelody >4  ||1 2 3 4 |\n}          ||\n"
	patchedScore := "Desktop Song by Author\ninstruments:PNO\n#timestamp:||| . . . |\n{ |4/4 |=C |vb120||\nmelody >4  ||5 5 6 5 |\n}          ||\n"
	if err := os.WriteFile(filepath.Join(desktopWs, "song.tymp"), []byte(origScore), 0o644); err != nil {
		t.Fatal(err)
	}

	desktopSvc, err := app.NewService(app.Options{
		WorkspaceDir:    desktopWs,
		CoreDir:         coreDir,
		IsDesktop:       true,
		CloudConfigPath: filepath.Join(t.TempDir(), "cloud_sync.json"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer desktopSvc.Close()
	desktopHTTP := server.New(desktopSvc, nil)
	defer desktopHTTP.Close()
	desktopTS := httptest.NewServer(desktopHTTP.Handler())
	defer desktopTS.Close()

	// Local desktop mode has NO agy -> local chat returns 400 (no auth needed, strictly gated on detection)
	if desktopSvc.GetSystemInfo().AI.HasAgy {
		t.Fatalf("expected desktop local HasAgy=false in isolated env")
	}
	resLocal, err := http.Post(desktopTS.URL+"/api/v1/ai/chat", "application/json", bytes.NewBufferString(`{"filePath":"song.tymp","prompt":"hi"}`))
	if err != nil {
		t.Fatal(err)
	}
	resLocal.Body.Close()
	if resLocal.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when local agy missing, got %d", resLocal.StatusCode)
	}

	// Cloud AI status before login: connected=false, zero network calls
	rUnauth, err := http.Get(desktopTS.URL + "/api/v1/cloud/ai/status")
	if err != nil {
		t.Fatal(err)
	}
	var stUnauth syncclient.CloudAIStatus
	_ = json.NewDecoder(rUnauth.Body).Decode(&stUnauth)
	rUnauth.Body.Close()
	if stUnauth.Connected {
		t.Fatalf("expected disconnected cloud AI status before login, got %+v", stUnauth)
	}

	// Register regular user WITHOUT invite code -> cloud AI chat returns 403 ai_invite_required
	regBody, _ := json.Marshal(map[string]any{
		"serverUrl": remoteTS.URL,
		"username":  "alice",
		"password":  "alice-pass-123",
	})
	rReg, err := http.Post(desktopTS.URL+"/api/v1/cloud/register", "application/json", bytes.NewReader(regBody))
	if err != nil {
		t.Fatal(err)
	}
	rReg.Body.Close()
	if rReg.StatusCode != 200 {
		t.Fatalf("cloud register failed: %d", rReg.StatusCode)
	}
	rForbidden, err := http.Post(desktopTS.URL+"/api/v1/cloud/ai/chat", "application/json", bytes.NewBufferString(`{"filePath":"song.tymp","currentText":"hi","prompt":"hi"}`))
	if err != nil {
		t.Fatal(err)
	}
	var forbidBody map[string]any
	_ = json.NewDecoder(rForbidden.Body).Decode(&forbidBody)
	rForbidden.Body.Close()
	if rForbidden.StatusCode != http.StatusForbidden || forbidBody["code"] != "ai_invite_required" {
		t.Fatalf("expected 403 ai_invite_required before invite unlock, got %d body=%v", rForbidden.StatusCode, forbidBody)
	}

	// Redeem invite code -> cloud AI unlocks, models list & streaming chat work!
	rRedeem, err := http.Post(desktopTS.URL+"/api/v1/cloud/redeem-invite", "application/json", bytes.NewBufferString(`{"inviteCode":"`+inviteToken+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	rRedeem.Body.Close()
	if rRedeem.StatusCode != 200 {
		t.Fatalf("redeem invite failed: %d", rRedeem.StatusCode)
	}

	rStat, err := http.Get(desktopTS.URL + "/api/v1/cloud/ai/status?refresh=1")
	if err != nil {
		t.Fatal(err)
	}
	var stReady syncclient.CloudAIStatus
	_ = json.NewDecoder(rStat.Body).Decode(&stReady)
	rStat.Body.Close()
	if !stReady.Connected || !stReady.AIAccess || !stReady.Status.HasAgy {
		t.Fatalf("expected connected + aiAccess + hasAgy on cloud status, got %+v", stReady)
	}

	rMod, err := http.Get(desktopTS.URL + "/api/v1/cloud/ai/models?refresh=1")
	if err != nil {
		t.Fatal(err)
	}
	var mods syncclient.CloudAIModelsResult
	_ = json.NewDecoder(rMod.Body).Decode(&mods)
	rMod.Body.Close()
	if rMod.StatusCode != 200 || len(mods.Models) < 2 || mods.Models[0].ID != "gemini-4-neon-xhigh" {
		t.Fatalf("unexpected cloud models response status=%d mods=%+v", rMod.StatusCode, mods)
	}

	// Subscribe to desktop local Event bus to capture bridged cloud AI events!
	var (
		evMu   sync.Mutex
		events []ai.StreamEvent
		doneCh = make(chan struct{})
		once   sync.Once
	)
	unsub := desktopSvc.Subscribe(func(ev app.Event) {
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
			once.Do(func() { close(doneCh) })
		}
	})
	defer unsub()

	chatReq, _ := json.Marshal(ai.ChatRequest{
		FilePath:    "song.tymp",
		CurrentText: origScore,
		Prompt:      "请给主旋律加和声",
		Model:       "gemini-4-neon-xhigh",
		Effort:      "medium", // MUST be stripped by desktop cloud proxy & omitted by server BuildAgyArgs!
		Permission:  ai.PermPatchReview,
	})
	rChat, err := http.Post(desktopTS.URL+"/api/v1/cloud/ai/chat", "application/json", bytes.NewReader(chatReq))
	if err != nil {
		t.Fatal(err)
	}
	var chatResp struct {
		TurnID string `json:"turnId"`
	}
	_ = json.NewDecoder(rChat.Body).Decode(&chatResp)
	rChat.Body.Close()
	if rChat.StatusCode != 200 || chatResp.TurnID == "" {
		t.Fatalf("cloud ai chat failed: status=%d resp=%+v", rChat.StatusCode, chatResp)
	}

	select {
	case <-doneCh:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for cloud AI WebSocket stream events")
	}

	var delta strings.Builder
	confirmedModel := ""
	evMu.Lock()
	for _, ev := range events {
		if ev.Source != "cloud" {
			t.Fatalf("expected source='cloud' on bridged AI event, got %q", ev.Source)
		}
		if ev.Model != "" {
			confirmedModel = ev.Model
		}
		if ev.Type == "delta" {
			delta.WriteString(ev.Text)
		}
		if ev.Type == "error" {
			t.Fatalf("unexpected cloud AI stream error: %+v", ev)
		}
	}
	evMu.Unlock()
	if delta.String() != "Cloud OK!" || confirmedModel != "gemini-4-neon-xhigh" {
		t.Fatalf("expected delta='Cloud OK!' & model='gemini-4-neon-xhigh', got delta=%q model=%q", delta.String(), confirmedModel)
	}

	// Register a pending proposal on the remote user's orchestrator and accept it via Desktop Cloud AI proxy:
	// MUST write BOTH remote user workspace AND local desktop workspace!
	prop, err := remoteSvc.RegisterProposal(&ai.PatchProposal{
		TurnID:       chatResp.TurnID,
		FilePath:     "song.tymp",
		BaseMissing:  true,
		Explanation:  "Cloud harmony patch",
		OriginalText: origScore,
		ProposedText: patchedScore,
	})
	if err != nil {
		t.Fatalf("RegisterProposal failed: %v", err)
	}

	rAcc, err := http.Post(desktopTS.URL+"/api/v1/cloud/ai/proposals/"+prop.ID+"/accept", "application/json", bytes.NewBufferString(`{"filePath":"song.tymp"}`))
	if err != nil {
		t.Fatal(err)
	}
	var accProp ai.PatchProposal
	_ = json.NewDecoder(rAcc.Body).Decode(&accProp)
	rAcc.Body.Close()
	if rAcc.StatusCode != 200 || accProp.Status != "accepted" || accProp.AfterSHA256 == "" {
		t.Fatalf("cloud accept failed: status=%d prop=%+v", rAcc.StatusCode, accProp)
	}
	localBytes, err := os.ReadFile(filepath.Join(desktopWs, "song.tymp"))
	if err != nil || string(localBytes) != patchedScore {
		t.Fatalf("expected desktop local song.tymp updated by cloud proposal accept, got %q (err=%v)", string(localBytes), err)
	}
	remoteUserFile := filepath.Join(remoteWs, "users", "alice", "song.tymp")
	remoteBytes, err := os.ReadFile(remoteUserFile)
	if err != nil || string(remoteBytes) != patchedScore {
		t.Fatalf("expected remote user song.tymp updated by cloud proposal accept, got %q (err=%v)", string(remoteBytes), err)
	}

	// Rollback turn via Desktop Cloud AI proxy -> MUST restore BOTH remote AND local desktop disk!
	rRb, err := http.Post(desktopTS.URL+"/api/v1/cloud/ai/turns/"+chatResp.TurnID+"/rollback", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	rRb.Body.Close()
	if rRb.StatusCode != 200 {
		t.Fatalf("cloud rollback failed: %d", rRb.StatusCode)
	}
	localAfterRb, _ := os.ReadFile(filepath.Join(desktopWs, "song.tymp"))
	if string(localAfterRb) != origScore {
		t.Fatalf("expected local desktop song.tymp rolled back to original, got %q", string(localAfterRb))
	}

	// Logout clears cloud state cleanly and stops WS stream
	rOut, err := http.Post(desktopTS.URL+"/api/v1/cloud/logout", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	rOut.Body.Close()
	rAfterOut, _ := http.Get(desktopTS.URL + "/api/v1/cloud/ai/status")
	var stOut syncclient.CloudAIStatus
	_ = json.NewDecoder(rAfterOut.Body).Decode(&stOut)
	rAfterOut.Body.Close()
	if stOut.Connected {
		t.Fatalf("expected connected=false after logout")
	}

	// 3. Separate desktop WITH local agy works with ZERO cloud login & ZERO invite code!
	desktopLocalSvc, err := app.NewService(app.Options{
		WorkspaceDir: desktopWs,
		CoreDir:      coreDir,
		IsDesktop:    true,
		AgyPath:      mockAgy,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer desktopLocalSvc.Close()
	if !desktopLocalSvc.GetSystemInfo().AI.HasAgy || desktopLocalSvc.Auth.Enabled() {
		t.Fatalf("expected local desktop HasAgy=true and AuthEnabled=false")
	}
	tid, err := desktopLocalSvc.AI.StartChat(ai.ChatRequest{
		FilePath:   "song.tymp",
		Prompt:     "local test",
		Permission: ai.PermPlan,
	})
	if err != nil || tid == "" {
		t.Fatalf("expected local desktop StartChat to succeed with zero auth, got tid=%q err=%v", tid, err)
	}
}

func TestDesktopCloudArtifactProxyAndUserIsolation(t *testing.T) {
	coreDir := strings.TrimSpace(os.Getenv("TYMP_CORE_DIR"))
	if coreDir == "" {
		var err error
		coreDir, err = filepath.Abs(filepath.Join("..", "..", "core"))
		if err != nil {
			t.Fatal(err)
		}
	}
	binDir := t.TempDir()
	mockAgy := writeMockAgyWithModels(t, binDir)
	brainBase := t.TempDir()
	convDir := filepath.Join(brainBase, "cloud-conv-1")
	if err := os.MkdirAll(convDir, 0o700); err != nil {
		t.Fatal(err)
	}
	planText := "# 云端编曲方案\n\n使用分解和弦伴奏。\n"
	if err := os.WriteFile(filepath.Join(convDir, "implementation_plan.md"), []byte(planText), 0o644); err != nil {
		t.Fatal(err)
	}

	remoteWs := t.TempDir()
	hash, _ := auth.HashPassword("admin-secret-999")
	const inviteToken = "INVITE-ART-2026"
	remoteSvc, err := app.NewService(app.Options{
		WorkspaceDir: remoteWs,
		CoreDir:      coreDir,
		IsDesktop:    false,
		AgyPath:      mockAgy,
		BrainBaseDir: brainBase,
		AuthConfig: auth.Config{
			Enabled:            true,
			PasswordHash:       hash,
			APITokenSHA256:     ai.SHA256Hex("admin-static-tok-test"),
			AIInviteCodeSHA256: ai.SHA256Hex(inviteToken),
			AllowRegister:      true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer remoteSvc.Close()
	remoteHTTP := server.New(remoteSvc, nil)
	defer remoteHTTP.Close()
	remoteTS := httptest.NewServer(remoteHTTP.Handler())
	defer remoteTS.Close()

	desktopWs := t.TempDir()
	desktopSvc, err := app.NewService(app.Options{
		WorkspaceDir:    desktopWs,
		CoreDir:         coreDir,
		IsDesktop:       true,
		CloudConfigPath: filepath.Join(t.TempDir(), "cloud_sync.json"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer desktopSvc.Close()
	desktopHTTP := server.New(desktopSvc, nil)
	defer desktopHTTP.Close()
	desktopTS := httptest.NewServer(desktopHTTP.Handler())
	defer desktopTS.Close()

	// Register alice via desktop cloud proxy WITH invite code
	regAlice, _ := json.Marshal(map[string]any{
		"serverUrl":  remoteTS.URL,
		"username":   "alice",
		"password":   "alice-pass-123",
		"inviteCode": inviteToken,
	})
	rReg, err := http.Post(desktopTS.URL+"/api/v1/cloud/register", "application/json", bytes.NewReader(regAlice))
	if err != nil || rReg.StatusCode != 200 {
		t.Fatalf("register alice failed: err=%v status=%v", err, rReg)
	}
	rReg.Body.Close()

	// Capture bridged cloud artifact event
	var (
		artMu sync.Mutex
		artID string
		done  = make(chan struct{})
		once  sync.Once
	)
	unsub := desktopSvc.Subscribe(func(ev app.Event) {
		if ev.Topic != "ai" {
			return
		}
		se, ok := ev.Data.(ai.StreamEvent)
		if !ok {
			return
		}
		if se.Type == "artifact" && se.Artifact != nil {
			artMu.Lock()
			artID = se.Artifact.ID
			artMu.Unlock()
		}
		if se.Type == "done" || se.Type == "error" {
			once.Do(func() { close(done) })
		}
	})
	defer unsub()

	chatReq, _ := json.Marshal(ai.ChatRequest{
		FilePath:    "song.tymp",
		CurrentText: "Demo by A\n{ |4/4 |=C |vb120 }||\nLV||1 2 3 4\n}||\n",
		Prompt:      "出方案",
		Permission:  ai.PermPlan,
	})
	rChat, err := http.Post(desktopTS.URL+"/api/v1/cloud/ai/chat", "application/json", bytes.NewReader(chatReq))
	if err != nil || rChat.StatusCode != 200 {
		t.Fatalf("cloud chat failed: err=%v status=%v", err, rChat)
	}
	rChat.Body.Close()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for cloud artifact turn")
	}
	artMu.Lock()
	gotID := artID
	artMu.Unlock()
	if gotID == "" {
		t.Fatalf("expected bridged artifact event from remote cloud server")
	}

	// Desktop fetches alice's cloud plan via GET /api/v1/cloud/ai/artifacts/{id}
	rArt, err := http.Get(desktopTS.URL + "/api/v1/cloud/ai/artifacts/" + gotID)
	if err != nil {
		t.Fatal(err)
	}
	var artResp ai.ArtifactContent
	_ = json.NewDecoder(rArt.Body).Decode(&artResp)
	rArt.Body.Close()
	if rArt.StatusCode != 200 || artResp.Content != planText || artResp.Name != "implementation_plan.md" {
		t.Fatalf("unexpected cloud artifact response status=%d resp=%+v", rArt.StatusCode, artResp)
	}

	// Register separate user bob on remote server directly -> MUST NOT access alice's artifact (404)
	regBob, _ := json.Marshal(map[string]any{
		"username":   "bob",
		"password":   "bob-pass-123",
		"inviteCode": inviteToken,
		"mode":       "token",
	})
	rBob, err := http.Post(remoteTS.URL+"/api/v1/auth/register", "application/json", bytes.NewReader(regBob))
	if err != nil || rBob.StatusCode != 200 {
		t.Fatalf("register bob failed: err=%v", err)
	}
	var bobAuth struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(rBob.Body).Decode(&bobAuth)
	rBob.Body.Close()

	reqCross, _ := http.NewRequest(http.MethodGet, remoteTS.URL+"/api/v1/ai/artifacts/"+gotID, nil)
	reqCross.Header.Set("Authorization", "Bearer "+bobAuth.Token)
	respCross, err := http.DefaultClient.Do(reqCross)
	if err != nil {
		t.Fatal(err)
	}
	respCross.Body.Close()
	if respCross.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 cross-user isolation for bob reading alice's artifact, got %d", respCross.StatusCode)
	}

	// Remote headless server MUST reject open-external with 404 (strictly desktop-only!)
	reqExt, _ := http.NewRequest(http.MethodPost, remoteTS.URL+"/api/v1/ai/artifacts/"+gotID+"/open-external", nil)
	reqExt.Header.Set("Authorization", "Bearer "+bobAuth.Token)
	respExt, err := http.DefaultClient.Do(reqExt)
	if err != nil {
		t.Fatal(err)
	}
	respExt.Body.Close()
	if respExt.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on remote server open-external, got %d", respExt.StatusCode)
	}
}

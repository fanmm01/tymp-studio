package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/server"
	"tymp-studio/internal/workspace"
)

func TestV151_P0_2_SVSRenderValidationReturns400(t *testing.T) {
	ws := t.TempDir()
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      "none",
		IsDesktop:    true,
		DisableAI:    true,
		SVSDir:       t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	hs := server.New(svc, nil)
	ts := httptest.NewServer(hs.Handler())
	t.Cleanup(func() { ts.Close(); hs.Close(); svc.Close() })

	body := `{"voicebankId":"chiaki-diffsinger","lang":"mandarin","notes":[{"midi":60,"startSec":0,"durSec":0.5,"lyric":"a"},{"midi":62,"startSec":999999,"durSec":0.5,"lyric":"b"}]}`
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/svs/render-phrase", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 Bad Request for extreme phrase span, got %d", resp.StatusCode)
	}
}

func TestV151_P1_11_And_P2_9_SVSUserAuthzRedactionAndCORS(t *testing.T) {
	ws := t.TempDir()
	acctFile := filepath.Join(t.TempDir(), "accounts.json")
	adminTok := "v151-admin-tok"
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      "none",
		DisableAI:    true,
		SVSDir:       t.TempDir(),
		AuthConfig: auth.Config{
			Enabled:        true,
			APITokenSHA256: auth.HashToken(adminTok),
			UsersFilePath:  acctFile,
			AllowRegister:  true,
			AllowedOrigins: []string{"https://localhost"},
			BindAddr:       "0.0.0.0:27865",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	hs := server.New(svc, nil)
	ts := httptest.NewServer(hs.Handler())
	t.Cleanup(func() { ts.Close(); hs.Close(); svc.Close() })

	// Register regular user
	regBody, _ := json.Marshal(map[string]string{"username": "alice", "password": "password1234"})
	regResp, err := http.Post(ts.URL+"/api/v1/auth/register", "application/json", bytes.NewReader(regBody))
	if err != nil {
		t.Fatal(err)
	}
	var regRes struct {
		Token       string `json:"token"`
		BearerToken string `json:"bearerToken"`
	}
	_ = json.NewDecoder(regResp.Body).Decode(&regRes)
	var sessCookie *http.Cookie
	for _, c := range regResp.Cookies() {
		if c.Name == auth.CookieName {
			sessCookie = c
			break
		}
	}
	regResp.Body.Close()
	userTok := regRes.Token
	if userTok == "" {
		userTok = regRes.BearerToken
	}
	if userTok == "" && sessCookie != nil {
		userTok = sessCookie.Value
	}
	if regResp.StatusCode != http.StatusOK || userTok == "" {
		t.Fatalf("register failed: status=%d tok=%q", regResp.StatusCode, userTok)
	}

	// P1-11a: Regular user MUST get 403 on /api/v1/svs/cache/clear
	clrReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/svs/cache/clear", nil)
	clrReq.Header.Set("Authorization", "Bearer "+userTok)
	clrResp, err := http.DefaultClient.Do(clrReq)
	if err != nil {
		t.Fatal(err)
	}
	clrResp.Body.Close()
	if clrResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for RoleUser on /api/v1/svs/cache/clear, got %d", clrResp.StatusCode)
	}

	// P1-11b: Regular user /api/v1/svs/status?refresh=1 must redact host paths
	stReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/svs/status?refresh=1", nil)
	stReq.Header.Set("Authorization", "Bearer "+userTok)
	stReq.Header.Set("Origin", "https://localhost")
	stResp, err := http.DefaultClient.Do(stReq)
	if err != nil {
		t.Fatal(err)
	}
	var stBody map[string]any
	_ = json.NewDecoder(stResp.Body).Decode(&stBody)
	stResp.Body.Close()
	if stResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on svs status, got %d", stResp.StatusCode)
	}
	for _, field := range []string{"workerScript", "pythonPath", "voicebanksDir"} {
		if v, _ := stBody[field].(string); v != "" {
			t.Fatalf("expected %s redacted for RoleUser, got %q", field, v)
		}
	}

	// P2-9: CORS Access-Control-Expose-Headers exposes X-Tymp-SVS-Cache & X-Tymp-SVS-Singer
	expose := stResp.Header.Get("Access-Control-Expose-Headers")
	if !strings.Contains(expose, "X-Tymp-SVS-Cache") || !strings.Contains(expose, "X-Tymp-SVS-Singer") {
		t.Fatalf("expected SVS headers exposed in CORS, got %q", expose)
	}
}

func TestV151_P1_16_And_P1_22_ExternalHandleGuardsAndSaveAsMeta(t *testing.T) {
	wsDir := t.TempDir()
	extDir := t.TempDir()
	extFile := filepath.Join(extDir, "song.tymp")
	_ = os.WriteFile(extFile, []byte("Song\n{ |4/4 |=C |vb120 }||\n>4||1 2 3 4 |\n}||\n"), 0o644)

	// SafePath must reject @-prefixed segments
	st, err := workspace.NewStore(wsDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.SafePath("@ext/abc/foo.tymp"); !errors.Is(err, workspace.ErrPathEscape) {
		t.Fatalf("workspace.Store.SafePath must reject @ext/ handles, got %v", err)
	}

	svc, err := app.NewService(app.Options{
		WorkspaceDir:       wsDir,
		CoreDir:            "none",
		IsDesktop:          true,
		DisableAI:          false,
		ExternalConfigPath: filepath.Join(t.TempDir(), "ext.json"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	opened, err := svc.OpenExternalFile(context.Background(), extFile)
	if err != nil {
		t.Fatal(err)
	}

	// P1-16: CreateScore / CreateScoreRawExclusive / DeleteScoreChecked / AI StartChat (non-Plan) must block @ext/
	if _, err := svc.CreateScoreRawExclusive(opened.Path, "x", wsDir); !errors.Is(err, workspace.ErrPathEscape) {
		t.Fatalf("CreateScoreRawExclusive must reject @ext/, got %v", err)
	}
	if err := svc.DeleteScoreChecked(opened.Path, opened.SHA256, wsDir); !errors.Is(err, workspace.ErrPathEscape) {
		t.Fatalf("DeleteScoreChecked must reject @ext/, got %v", err)
	}
	if _, err := svc.AI.StartChat(ai.ChatRequest{
		FilePath:   opened.Path,
		Prompt:     "arrange",
		Permission: ai.PermPatchReview,
	}); err == nil {
		t.Fatalf("StartAIChat with TierScoreEdit must reject @ext/ external file")
	}

	// P1-22: SaveAsExternalFile writes sidecar meta when provided
	saveAs := filepath.Join(extDir, "saved_with_meta.tymp")
	meta := &workspace.ProjectMeta{
		Version:            1,
		VocalEngineByVoice: map[string]string{"0": "diffsinger"},
		VocalSingerByVoice: map[string]string{"0": "qixuan-diffsinger"},
		LyricPronunciations: []workspace.LyricPronunciation{
			{VoiceLine: 3, Slot: 0, Col: 0, LyricText: "长", Ruby: "cháng"},
		},
	}
	res, err := svc.SaveAsExternalFile(context.Background(), saveAs, opened.Content, meta)
	if err != nil {
		t.Fatalf("SaveAsExternalFile failed: %v", err)
	}
	loadedMeta, err := svc.LoadMeta(res.Path)
	if err != nil || loadedMeta.VocalSingerByVoice["0"] != "qixuan-diffsinger" || len(loadedMeta.LyricPronunciations) != 1 {
		t.Fatalf("SaveAsExternalFile did not preserve meta: %+v err=%v", loadedMeta, err)
	}
}

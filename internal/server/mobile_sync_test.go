package server_test

import (
	"bytes"
	"encoding/json"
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

	"github.com/gorilla/websocket"
)

func newAuthedMobileServer(t *testing.T, password string, allowedOrigins []string) (*app.Service, *httptest.Server, string) {
	t.Helper()
	ws := t.TempDir()
	coreDir, err := filepath.Abs(filepath.Join("..", "..", "core"))
	if err != nil {
		t.Fatal(err)
	}
	hash, err := auth.HashPassword(password)
	if err != nil {
		t.Fatal(err)
	}
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      coreDir,
		IsDesktop:    false,
		AuthConfig: auth.Config{
			Enabled:        true,
			PasswordHash:   hash,
			AllowedOrigins: allowedOrigins,
			BindAddr:       "0.0.0.0:0",
		},
	})
	if err != nil {
		t.Fatalf("app.NewService failed: %v", err)
	}
	hs := server.New(svc, nil)
	ts := httptest.NewServer(hs.Handler())
	t.Cleanup(func() {
		ts.Close()
		hs.Close()
		svc.Close()
	})
	return svc, ts, ws
}

func TestMobileTokenLoginWSTicketAndCORS(t *testing.T) {
	const pass = "tymp-mobile-secret-123"
	_, ts, _ := newAuthedMobileServer(t, pass, []string{"capacitor://localhost", "https://localhost"})

	// 1. CORS preflight: allow whitelisted capacitor origin, reject foreign origin
	reqOpt, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/v1/file", nil)
	reqOpt.Header.Set("Origin", "capacitor://localhost")
	resOpt, err := http.DefaultClient.Do(reqOpt)
	if err != nil {
		t.Fatal(err)
	}
	resOpt.Body.Close()
	if resOpt.StatusCode != http.StatusNoContent {
		t.Fatalf("expected 204 for allowed preflight, got %d", resOpt.StatusCode)
	}
	if got := resOpt.Header.Get("Access-Control-Allow-Origin"); got != "capacitor://localhost" {
		t.Fatalf("unexpected ACAO header: %q", got)
	}
	if !strings.Contains(resOpt.Header.Get("Access-Control-Allow-Headers"), "If-Match") {
		t.Fatalf("expected If-Match in Access-Control-Allow-Headers: %q", resOpt.Header.Get("Access-Control-Allow-Headers"))
	}

	reqBadOpt, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/v1/file", nil)
	reqBadOpt.Header.Set("Origin", "https://evil.example")
	resBadOpt, err := http.DefaultClient.Do(reqBadOpt)
	if err != nil {
		t.Fatal(err)
	}
	resBadOpt.Body.Close()
	if resBadOpt.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed origin preflight, got %d", resBadOpt.StatusCode)
	}

	// 2. Public /api/v1/ping before auth hides detailed capabilities
	pingRes, err := http.Get(ts.URL + "/api/v1/ping")
	if err != nil {
		t.Fatal(err)
	}
	var pingUnauth map[string]any
	_ = json.NewDecoder(pingRes.Body).Decode(&pingUnauth)
	pingRes.Body.Close()
	if pingRes.StatusCode != 200 || pingUnauth["ok"] != true || pingUnauth["authenticated"] != false {
		t.Fatalf("unexpected unauth ping: %v", pingUnauth)
	}

	// 3. Token mode login returns Bearer session token without setting cookie
	loginBody := bytes.NewBufferString(`{"secret":"` + pass + `","mode":"token"}`)
	loginRes, err := http.Post(ts.URL+"/api/v1/auth/login", "application/json", loginBody)
	if err != nil {
		t.Fatal(err)
	}
	var loginPayload struct {
		OK        bool   `json:"ok"`
		Token     string `json:"token"`
		ExpiresAt string `json:"expiresAt"`
	}
	_ = json.NewDecoder(loginRes.Body).Decode(&loginPayload)
	loginRes.Body.Close()
	if loginRes.StatusCode != 200 || !loginPayload.OK || loginPayload.Token == "" {
		t.Fatalf("expected token login success, got status=%d payload=%+v", loginRes.StatusCode, loginPayload)
	}

	// Authenticated /api/v1/ping includes capability flags
	pingAuthReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/ping", nil)
	pingAuthReq.Header.Set("Authorization", "Bearer "+loginPayload.Token)
	pingAuthRes, err := http.DefaultClient.Do(pingAuthReq)
	if err != nil {
		t.Fatal(err)
	}
	var pingAuth map[string]any
	_ = json.NewDecoder(pingAuthRes.Body).Decode(&pingAuth)
	pingAuthRes.Body.Close()
	if pingAuth["authenticated"] != true || pingAuth["capabilities"] == nil {
		t.Fatalf("expected authenticated ping capabilities, got %v", pingAuth)
	}

	// 4. Issue 30s one-time WS ticket
	tReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/auth/ws-ticket", nil)
	tReq.Header.Set("Authorization", "Bearer "+loginPayload.Token)
	tRes, err := http.DefaultClient.Do(tReq)
	if err != nil {
		t.Fatal(err)
	}
	var ticketResp struct {
		Ticket     string `json:"ticket"`
		TTLSeconds int    `json:"ttlSeconds"`
	}
	_ = json.NewDecoder(tRes.Body).Decode(&ticketResp)
	tRes.Body.Close()
	if tRes.StatusCode != 200 || ticketResp.Ticket == "" || ticketResp.TTLSeconds != 30 {
		t.Fatalf("unexpected ws-ticket response: status=%d body=%+v", tRes.StatusCode, ticketResp)
	}

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws"
	wsHdr := http.Header{"Origin": []string{"capacitor://localhost"}}

	// Permanent Bearer token in ?ticket= must be REJECTED
	_, badResp, err := websocket.DefaultDialer.Dial(wsURL+"?ticket="+loginPayload.Token, wsHdr)
	if err == nil || (badResp != nil && badResp.StatusCode != http.StatusUnauthorized) {
		t.Fatalf("expected permanent token in ?ticket= to fail 401, err=%v resp=%v", err, badResp)
	}

	// First use of one-time ticket succeeds
	conn, okResp, err := websocket.DefaultDialer.Dial(wsURL+"?ticket="+ticketResp.Ticket, wsHdr)
	if err != nil {
		t.Fatalf("expected valid ws-ticket dial success, got err=%v resp=%v", err, okResp)
	}
	_ = conn.Close()

	// Second replay of the SAME ticket must be REJECTED (strictly one-time!)
	_, replayResp, err := websocket.DefaultDialer.Dial(wsURL+"?ticket="+ticketResp.Ticket, wsHdr)
	if err == nil || (replayResp != nil && replayResp.StatusCode != http.StatusUnauthorized) {
		t.Fatalf("expected replayed ws-ticket to fail 401, err=%v resp=%v", err, replayResp)
	}

	// Logout revokes Bearer session token
	loReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/auth/logout", nil)
	loReq.Header.Set("Authorization", "Bearer "+loginPayload.Token)
	loRes, err := http.DefaultClient.Do(loReq)
	if err != nil {
		t.Fatal(err)
	}
	loRes.Body.Close()

	afterReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/files", nil)
	afterReq.Header.Set("Authorization", "Bearer "+loginPayload.Token)
	afterRes, err := http.DefaultClient.Do(afterReq)
	if err != nil {
		t.Fatal(err)
	}
	afterRes.Body.Close()
	if afterRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected revoked bearer token to return 401, got %d", afterRes.StatusCode)
	}
}

func TestMobileIfMatchConflictAndSyncManifest(t *testing.T) {
	_, ts, ws := newTestServer(t)

	initial := "Demo by Test\ninstruments: PNO\n#timestamp:|||\n{ |4/4 |=C |vb120 }||\nLV||1   2   3   4   \n}||\n"
	if err := os.WriteFile(filepath.Join(ws, "demo.tymp"), []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "demo.tymp.tympproj.json"), []byte(`{"version":1}`), 0o644); err != nil {
		t.Fatal(err)
	}
	// Hidden snapshot directory must be excluded from sync manifest
	snapDir := filepath.Join(ws, ".tymp-snapshots")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snapDir, "old.tymp"), []byte("snap"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. GET /api/v1/sync/manifest
	mRes, err := http.Get(ts.URL + "/api/v1/sync/manifest")
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		WorkspaceRoot string `json:"workspaceRoot"`
		Entries       []struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
			Size   int64  `json:"size"`
			MTime  string `json:"mtime"`
		} `json:"entries"`
	}
	_ = json.NewDecoder(mRes.Body).Decode(&manifest)
	mRes.Body.Close()
	if mRes.StatusCode != 200 || len(manifest.Entries) != 2 {
		t.Fatalf("expected 2 manifest entries (.tymp + .tympproj.json), got status=%d entries=%+v", mRes.StatusCode, manifest.Entries)
	}
	var demoSHA string
	for _, e := range manifest.Entries {
		if e.Path == "demo.tymp" {
			demoSHA = e.SHA256
		}
		if strings.Contains(e.Path, ".tymp-snapshots") {
			t.Fatalf("manifest leaked snapshot entry: %s", e.Path)
		}
	}
	if demoSHA == "" {
		t.Fatal("missing demo.tymp sha256 in manifest")
	}

	// 2. PUT /api/v1/file with matching If-Match header succeeds
	updated := strings.Replace(initial, "1   2", "5   6", 1)
	body1, _ := json.Marshal(map[string]any{"path": "demo.tymp", "content": updated, "reason": "sync"})
	put1, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/file", bytes.NewReader(body1))
	put1.Header.Set("Content-Type", "application/json")
	put1.Header.Set("If-Match", `"`+demoSHA+`"`)
	r1, err := http.DefaultClient.Do(put1)
	if err != nil {
		t.Fatal(err)
	}
	var r1Body struct {
		OK     bool   `json:"ok"`
		SHA256 string `json:"sha256"`
	}
	_ = json.NewDecoder(r1.Body).Decode(&r1Body)
	r1.Body.Close()
	if r1.StatusCode != 200 || !r1Body.OK || r1Body.SHA256 == demoSHA {
		t.Fatalf("expected matching If-Match save 200, got %d %+v", r1.StatusCode, r1Body)
	}

	// 3. PUT /api/v1/file with stale If-Match header returns 409 Conflict w/ currentSha256 & mtime
	staleBody, _ := json.Marshal(map[string]any{"path": "demo.tymp", "content": initial, "reason": "stale-sync"})
	put2, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/file", bytes.NewReader(staleBody))
	put2.Header.Set("Content-Type", "application/json")
	put2.Header.Set("If-Match", `"`+demoSHA+`"`)
	r2, err := http.DefaultClient.Do(put2)
	if err != nil {
		t.Fatal(err)
	}
	var conflict map[string]any
	_ = json.NewDecoder(r2.Body).Decode(&conflict)
	r2.Body.Close()
	if r2.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict on stale If-Match, got %d body=%v", r2.StatusCode, conflict)
	}
	if conflict["currentSha256"] != r1Body.SHA256 || conflict["expectedSha256"] != demoSHA || conflict["mtime"] == "" {
		t.Fatalf("unexpected 409 conflict payload: %v", conflict)
	}
}

func TestRealAiModelsParsingAndEndpoint(t *testing.T) {
	sample := "Fetching available models...\n" +
		"gemini-4-neon-high\tGemini 4 Neon (High)\n" +
		"claude-opus-5-5-high\tClaude Opus 5.5 (High)\n" +
		"gemini-4-neon-high\tDuplicate Should Skip\n" +
		"\n"
	parsed := ai.ParseAgyModelsOutput(sample)
	if len(parsed) != 2 {
		t.Fatalf("expected 2 unique parsed models, got %+v", parsed)
	}
	if parsed[0].ID != "gemini-4-neon-high" || parsed[0].Name != "Gemini 4 Neon (High)" {
		t.Fatalf("unexpected first model: %+v", parsed[0])
	}
	if parsed[1].ID != "claude-opus-5-5-high" || parsed[1].Name != "Claude Opus 5.5 (High)" {
		t.Fatalf("unexpected second model: %+v", parsed[1])
	}

	// Empty model must OMIT --model instead of forcing legacy fake "flash"
	argsDef, err := ai.BuildAgyArgs(ai.ChatRequest{
		Permission: ai.PermPlan,
		Effort:     "xhigh",
	}, ai.Config{}, "")
	if err != nil {
		t.Fatalf("BuildAgyArgs empty model failed: %v", err)
	}
	for _, a := range argsDef {
		if a == "--model" || a == "flash" || a == "flash_lite" || a == "pro" {
			t.Fatalf("expected --model omitted for empty model, got args=%v", argsDef)
		}
	}
	joinedDef := strings.Join(argsDef, " ")
	if !strings.Contains(joinedDef, "--effort xhigh") {
		t.Fatalf("expected --effort xhigh preserved, got args=%v", argsDef)
	}

	// Explicit real model ID passes through verbatim
	argsExplicit, err := ai.BuildAgyArgs(ai.ChatRequest{
		Model:      "claude-sonnet-5-5-high",
		Permission: ai.PermPatchReview,
	}, ai.Config{}, "")
	if err != nil {
		t.Fatalf("BuildAgyArgs explicit model failed: %v", err)
	}
	if !strings.Contains(strings.Join(argsExplicit, " "), "--model claude-sonnet-5-5-high") {
		t.Fatalf("expected explicit model passed verbatim, got args=%v", argsExplicit)
	}

	// GET /api/v1/ai/models endpoint requires auth when authEnabled and responds cleanly when authorized
	const pass = "ai-models-secret-9"
	_, ts, _ := newAuthedMobileServer(t, pass, nil)
	unauthRes, err := http.Get(ts.URL + "/api/v1/ai/models")
	if err != nil {
		t.Fatal(err)
	}
	unauthRes.Body.Close()
	if unauthRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated /api/v1/ai/models, got %d", unauthRes.StatusCode)
	}

	loginRes, err := http.Post(ts.URL+"/api/v1/auth/login", "application/json", bytes.NewBufferString(`{"secret":"`+pass+`","mode":"token"}`))
	if err != nil {
		t.Fatal(err)
	}
	var lp struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(loginRes.Body).Decode(&lp)
	loginRes.Body.Close()

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/ai/models", nil)
	req.Header.Set("Authorization", "Bearer "+lp.Token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/v1/ai/models, got %d", res.StatusCode)
	}
	var body struct {
		Models        []ai.ModelInfo `json:"models"`
		DefaultModel  string         `json:"defaultModel"`
		LastUsedModel string         `json:"lastUsedModel"`
		Error         string         `json:"error"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatalf("decode /api/v1/ai/models failed: %v", err)
	}
	for _, m := range body.Models {
		if m.ID == "flash" || m.ID == "flash_lite" || m.ID == "pro" {
			t.Fatalf("legacy fake model alias leaked into /api/v1/ai/models: %+v", m)
		}
	}
}

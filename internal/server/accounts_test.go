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
	"time"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/server"

	"github.com/gorilla/websocket"
)

func newMultiUserServer(t *testing.T, ws, adminPass, inviteToken string, disableRegister bool) (*app.Service, *server.HTTPServer) {
	t.Helper()
	coreDir, err := filepath.Abs(filepath.Join("..", "..", "core"))
	if err != nil {
		t.Fatal(err)
	}
	var passHash string
	if adminPass != "" {
		passHash, err = auth.HashPassword(adminPass)
		if err != nil {
			t.Fatal(err)
		}
	}
	const defaultAdminTok = "tymp-admin-static-token-test"
	inviteHash := ""
	if inviteToken != "" {
		inviteHash = auth.HashToken(inviteToken)
	}
	svc, err := app.NewService(app.Options{
		WorkspaceDir:      ws,
		CoreDir:           coreDir,
		DisableRegister:   disableRegister,
		AllowAIFullAccess: true,
		IsDesktop:         false,
		AuthConfig: auth.Config{
			Enabled:            true,
			PasswordHash:       passHash,
			APITokenSHA256:     auth.HashToken(defaultAdminTok),
			AIInviteCodeSHA256: inviteHash,
			AllowAIFullAccess:  true,
			BindAddr:           "0.0.0.0:27865",
			AllowedOrigins:     []string{"https://localhost", "capacitor://localhost"},
		},
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	hs := server.New(svc, nil)
	t.Cleanup(func() {
		hs.Close()
		svc.Close()
	})
	return svc, hs
}

func doRec(h http.Handler, method, path, ip, bearer, body string) *httptest.ResponseRecorder {
	var rBody *bytes.Buffer
	if body != "" {
		rBody = bytes.NewBufferString(body)
	} else {
		rBody = bytes.NewBuffer(nil)
	}
	req := httptest.NewRequest(method, path, rBody)
	req.RemoteAddr = ip + ":12345"
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestMultiUserRegisterWorkspaceIsolationAndPermanentInviteUnlock(t *testing.T) {
	ws := t.TempDir()
	const adminPass = "admin-master-pass-999"
	const inviteV1 = "tymp_invite_v1_secret"
	const inviteV2 = "tymp_invite_v2_rotated"

	_, hs := newMultiUserServer(t, ws, adminPass, inviteV1, false)
	h := hs.Handler()

	// 1. Alice registers WITHOUT invite code -> succeeds, aiAccess=false
	rRegA := doRec(h, http.MethodPost, "/api/v1/auth/register", "10.0.1.1", "",
		`{"username":"Alice","password":"alice-password","mode":"token"}`)
	if rRegA.Code != 200 {
		t.Fatalf("alice register failed: %d %s", rRegA.Code, rRegA.Body.String())
	}
	var regA struct {
		OK       bool   `json:"ok"`
		Token    string `json:"token"`
		Username string `json:"username"`
		Role     string `json:"role"`
		AIAccess bool   `json:"aiAccess"`
	}
	_ = json.Unmarshal(rRegA.Body.Bytes(), &regA)
	if !regA.OK || regA.Token == "" || regA.Username != "alice" || regA.Role != "user" || regA.AIAccess {
		t.Fatalf("unexpected alice register payload: %+v", regA)
	}

	// Duplicate username rejected with 409 user_exists
	rDup := doRec(h, http.MethodPost, "/api/v1/auth/register", "10.0.1.2", "",
		`{"username":"alice","password":"other-password","mode":"token"}`)
	if rDup.Code != http.StatusConflict {
		t.Fatalf("expected 409 duplicate user, got %d %s", rDup.Code, rDup.Body.String())
	}

	// 2. Alice can read/write/sync inside her isolated workspace users/alice/
	rPutA := doRec(h, http.MethodPut, "/api/v1/file", "10.0.1.1", regA.Token,
		`{"path":"alice_song.tymp","content":"Alice Song by Alice\n","reason":"new","createOnly":true}`)
	if rPutA.Code != 200 {
		t.Fatalf("alice create file failed: %d %s", rPutA.Code, rPutA.Body.String())
	}
	if _, err := os.Stat(filepath.Join(ws, "users", "alice", "alice_song.tymp")); err != nil {
		t.Fatalf("expected file inside users/alice/, got err=%v", err)
	}

	// Neither alice nor admin can read .tymp-users.json via API
	if rec := doRec(h, http.MethodGet, "/api/v1/file?path=.tymp-users.json&raw=1", "10.0.1.1", regA.Token, ""); rec.Code != 403 {
		t.Fatalf("alice reading .tymp-users.json expected 403, got %d", rec.Code)
	}
	if rec := doRec(h, http.MethodGet, "/api/v1/file?path=../../.tymp-users.json&raw=1", "10.0.1.1", regA.Token, ""); rec.Code != 403 {
		t.Fatalf("alice traversal to .tymp-users.json expected 403, got %d", rec.Code)
	}
	if rec := doRec(h, http.MethodGet, "/api/v1/file?path=.tymp-users.json&raw=1", "10.0.1.9", "tymp-admin-static-token-test", ""); rec.Code != 403 {
		t.Fatalf("admin reading .tymp-users.json expected 403, got %d", rec.Code)
	}
	// P0-2 regression: AI invite code MUST NOT authenticate as admin Bearer!
	if rec := doRec(h, http.MethodGet, "/api/v1/files", "10.0.1.9", inviteV1, ""); rec.Code != 401 {
		t.Fatalf("invite code used as admin Bearer expected 401, got %d", rec.Code)
	}

	// 3. Alice's AI endpoints are strictly gated with 403 ai_invite_required (while /ai/status returns 200 aiAccess=false)
	rAiStat := doRec(h, http.MethodGet, "/api/v1/ai/status", "10.0.1.1", regA.Token, "")
	if rAiStat.Code != 200 || !strings.Contains(rAiStat.Body.String(), `"aiAccess":false`) {
		t.Fatalf("unexpected /ai/status for locked alice: %d %s", rAiStat.Code, rAiStat.Body.String())
	}
	for _, tc := range []struct{ m, p, b string }{
		{http.MethodGet, "/api/v1/ai/models", ""},
		{http.MethodPost, "/api/v1/ai/chat", `{"filePath":"alice_song.tymp","prompt":"hi"}`},
		{http.MethodPost, "/api/v1/ai/kill", `{"turnId":"t1"}`},
		{http.MethodPost, "/api/v1/ai/elevate", `{"secret":"admin-master-pass-999"}`},
		{http.MethodPost, "/api/v1/ai/proposals/p1/accept", `{}`},
		{http.MethodPost, "/api/v1/ai/turns/t1/rollback", `{}`},
	} {
		rec := doRec(h, tc.m, tc.p, "10.0.1.1", regA.Token, tc.b)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"ai_invite_required"`) {
			t.Fatalf("%s %s expected 403 ai_invite_required, got %d %s", tc.m, tc.p, rec.Code, rec.Body.String())
		}
	}

	// 4. Bob fails registration with wrong invite code (no partial account created), succeeds with valid --token
	rBadBob := doRec(h, http.MethodPost, "/api/v1/auth/register", "10.0.2.1", "",
		`{"username":"bob","password":"bob-password","inviteCode":"wrong-code","mode":"token"}`)
	if rBadBob.Code != http.StatusForbidden || !strings.Contains(rBadBob.Body.String(), `"invalid_invite_code"`) {
		t.Fatalf("expected 403 invalid_invite_code for bob, got %d %s", rBadBob.Code, rBadBob.Body.String())
	}
	rRegB := doRec(h, http.MethodPost, "/api/v1/auth/register", "10.0.2.2", "",
		`{"username":"bob","password":"bob-password","inviteCode":"`+inviteV1+`","mode":"token"}`)
	if rRegB.Code != 200 {
		t.Fatalf("bob register with invite failed: %d %s", rRegB.Code, rRegB.Body.String())
	}
	var regB struct {
		Token    string `json:"token"`
		AIAccess bool   `json:"aiAccess"`
	}
	_ = json.Unmarshal(rRegB.Body.Bytes(), &regB)
	if !regB.AIAccess || regB.Token == "" {
		t.Fatalf("expected bob aiAccess=true: %+v", regB)
	}

	// 5. Strict cross-account workspace isolation (bob cannot see alice's files & vice versa)
	rPutB := doRec(h, http.MethodPut, "/api/v1/file", "10.0.2.2", regB.Token,
		`{"path":"bob_song.tymp","content":"Bob Song by Bob\n","reason":"new","createOnly":true}`)
	if rPutB.Code != 200 {
		t.Fatalf("bob put failed: %d %s", rPutB.Code, rPutB.Body.String())
	}
	rListB := doRec(h, http.MethodGet, "/api/v1/files", "10.0.2.2", regB.Token, "")
	if strings.Contains(rListB.Body.String(), "alice_song.tymp") || !strings.Contains(rListB.Body.String(), "bob_song.tymp") {
		t.Fatalf("bob file listing leaked or missing files: %s", rListB.Body.String())
	}
	rManB := doRec(h, http.MethodGet, "/api/v1/sync/manifest", "10.0.2.2", regB.Token, "")
	if strings.Contains(rManB.Body.String(), "alice_song.tymp") || !strings.Contains(rManB.Body.String(), "bob_song.tymp") {
		t.Fatalf("bob sync manifest leaked: %s", rManB.Body.String())
	}
	if rec := doRec(h, http.MethodGet, "/api/v1/file?path=alice_song.tymp&raw=1", "10.0.2.2", regB.Token, ""); rec.Code != 404 {
		t.Fatalf("bob opening alice_song.tymp expected 404, got %d", rec.Code)
	}
	if rec := doRec(h, http.MethodGet, "/api/v1/file?path=../alice/alice_song.tymp&raw=1", "10.0.2.2", regB.Token, ""); rec.Code != 403 {
		t.Fatalf("bob traversing to alice_song.tymp expected 403, got %d", rec.Code)
	}

	// 6. Alice redeems invite code -> bad code rejected, valid code upgrades live session immediately!
	rBadRed := doRec(h, http.MethodPost, "/api/v1/auth/redeem-invite", "10.0.3.1", regA.Token, `{"inviteCode":"nope"}`)
	if rBadRed.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on bad invite redeem, got %d", rBadRed.Code)
	}
	rOkRed := doRec(h, http.MethodPost, "/api/v1/auth/redeem-invite", "10.0.3.2", regA.Token, `{"inviteCode":"`+inviteV1+`"}`)
	if rOkRed.Code != 200 || !strings.Contains(rOkRed.Body.String(), `"aiAccess":true`) {
		t.Fatalf("alice invite redeem failed: %d %s", rOkRed.Code, rOkRed.Body.String())
	}
	rStatAfter := doRec(h, http.MethodGet, "/api/v1/auth/status", "10.0.3.2", regA.Token, "")
	if rStatAfter.Code != 200 || !strings.Contains(rStatAfter.Body.String(), `"aiAccess":true`) {
		t.Fatalf("expected live session immediately upgraded to aiAccess=true: %s", rStatAfter.Body.String())
	}
	rModelsA := doRec(h, http.MethodGet, "/api/v1/ai/models", "10.0.3.2", regA.Token, "")
	if rModelsA.Code != 200 {
		t.Fatalf("unlocked alice /api/v1/ai/models expected 200, got %d %s", rModelsA.Code, rModelsA.Body.String())
	}

	// Even unlocked regular user can NEVER elevate to Tier 4 host-unrestricted!
	rElevA := doRec(h, http.MethodPost, "/api/v1/ai/elevate", "10.0.3.2", regA.Token, `{"secret":"`+adminPass+`"}`)
	if rElevA.Code != http.StatusForbidden {
		t.Fatalf("regular user elevate expected 403, got %d %s", rElevA.Code, rElevA.Body.String())
	}

	// 7. Rotate server --token to inviteV2 on restart -> alice stays PERMANENTLY unlocked!
	_, hs2 := newMultiUserServer(t, ws, adminPass, inviteV2, false)
	h2 := hs2.Handler()
	rLogA := doRec(h2, http.MethodPost, "/api/v1/auth/login", "10.0.4.1", "",
		`{"username":"alice","password":"alice-password","mode":"token"}`)
	if rLogA.Code != 200 || !strings.Contains(rLogA.Body.String(), `"aiAccess":true`) {
		t.Fatalf("alice lost permanent aiAccess after token rotation: %d %s", rLogA.Code, rLogA.Body.String())
	}
	// New user charlie CANNOT use old inviteV1, MUST use inviteV2
	rOldC := doRec(h2, http.MethodPost, "/api/v1/auth/register", "10.0.4.2", "",
		`{"username":"charlie","password":"charlie-password","inviteCode":"`+inviteV1+`","mode":"token"}`)
	if rOldC.Code != http.StatusForbidden {
		t.Fatalf("old rotated token should fail for new registration, got %d", rOldC.Code)
	}
	rNewC := doRec(h2, http.MethodPost, "/api/v1/auth/register", "10.0.4.3", "",
		`{"username":"charlie","password":"charlie-password","inviteCode":"`+inviteV2+`","mode":"token"}`)
	if rNewC.Code != 200 || !strings.Contains(rNewC.Body.String(), `"aiAccess":true`) {
		t.Fatalf("new rotated token should succeed for charlie, got %d %s", rNewC.Code, rNewC.Body.String())
	}

	// 8. --disable-register blocks new signups while existing accounts can still log in
	_, hs3 := newMultiUserServer(t, ws, adminPass, inviteV2, true)
	h3 := hs3.Handler()
	rBlocked := doRec(h3, http.MethodPost, "/api/v1/auth/register", "10.0.5.1", "",
		`{"username":"dave","password":"dave-password","mode":"token"}`)
	if rBlocked.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when registration disabled, got %d", rBlocked.Code)
	}
	rStillLogin := doRec(h3, http.MethodPost, "/api/v1/auth/login", "10.0.5.2", "",
		`{"username":"alice","password":"alice-password","mode":"token"}`)
	if rStillLogin.Code != 200 {
		t.Fatalf("existing user login should work when register disabled, got %d", rStillLogin.Code)
	}
}

func TestMultiUserWebSocketEventIsolation(t *testing.T) {
	ws := t.TempDir()
	const invite = "tymp_ws_iso_token"
	svc, hs := newMultiUserServer(t, ws, "", invite, false)
	ts := httptest.NewServer(hs.Handler())
	defer ts.Close()

	// Register alice (no AI) & bob (with AI)
	regUser := func(body string) string {
		res, err := http.Post(ts.URL+"/api/v1/auth/register", "application/json", bytes.NewBufferString(body))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var p struct {
			Token string `json:"token"`
		}
		_ = json.NewDecoder(res.Body).Decode(&p)
		if res.StatusCode != 200 || p.Token == "" {
			t.Fatalf("register failed status=%d", res.StatusCode)
		}
		return p.Token
	}
	tokA := regUser(`{"username":"alice","password":"alice-password","mode":"token"}`)
	tokB := regUser(`{"username":"bob","password":"bob-password","inviteCode":"` + invite + `","mode":"token"}`)

	dialWS := func(tok string) *websocket.Conn {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/auth/ws-ticket", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		tr, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var tp struct {
			Ticket string `json:"ticket"`
		}
		_ = json.NewDecoder(tr.Body).Decode(&tp)
		tr.Body.Close()
		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ws?ticket=" + tp.Ticket
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": {"https://localhost"}})
		if err != nil {
			t.Fatalf("dial ws failed: %v", err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		return conn
	}

	wsA := dialWS(tokA)
	wsB := dialWS(tokB)

	// Broadcast bob's AI event and alice's unauthorized AI event, then alice's own file_changed event
	svc.Broadcast(app.Event{Topic: "ai", Owner: "bob", Data: map[string]string{"secret": "bob-only"}})
	svc.Broadcast(app.Event{Topic: "ai", Owner: "alice", Data: map[string]string{"secret": "blocked-no-invite"}})
	svc.Broadcast(app.Event{Topic: "file_changed", Owner: "alice", Data: map[string]string{"path": "mine.tymp"}})

	_ = wsA.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msgA, err := wsA.ReadMessage()
	if err != nil {
		t.Fatalf("alice ws read failed: %v", err)
	}
	if !strings.Contains(string(msgA), "mine.tymp") || strings.Contains(string(msgA), "bob-only") || strings.Contains(string(msgA), "blocked-no-invite") {
		t.Fatalf("alice received unexpected WS event: %s", string(msgA))
	}

	_ = wsB.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msgB, err := wsB.ReadMessage()
	if err != nil {
		t.Fatalf("bob ws read failed: %v", err)
	}
	if !strings.Contains(string(msgB), "bob-only") {
		t.Fatalf("bob expected own AI event, got: %s", string(msgB))
	}
}

func TestRememberMe30DaySessionPersistenceAcrossRestart(t *testing.T) {
	ws := t.TempDir()
	const adminPass = "admin-pass-remember-888"
	const inviteTok = "tymp_remember_invite_secret"

	_, hs1 := newMultiUserServer(t, ws, adminPass, inviteTok, false)
	h1 := hs1.Handler()

	// 1. Alice registers with rememberMe=true -> ~30-day TTL & persisted hash
	rRegA := doRec(h1, http.MethodPost, "/api/v1/auth/register", "10.9.1.1", "",
		`{"username":"alice","password":"alice-password","mode":"token","rememberMe":true}`)
	if rRegA.Code != 200 {
		t.Fatalf("alice register failed: %d %s", rRegA.Code, rRegA.Body.String())
	}
	var regA struct {
		OK         bool   `json:"ok"`
		Token      string `json:"token"`
		RememberMe bool   `json:"rememberMe"`
		ExpiresAt  string `json:"expiresAt"`
		AIAccess   bool   `json:"aiAccess"`
	}
	if err := json.Unmarshal(rRegA.Body.Bytes(), &regA); err != nil {
		t.Fatal(err)
	}
	if !regA.OK || regA.Token == "" || !regA.RememberMe || regA.AIAccess {
		t.Fatalf("unexpected alice register payload: %+v", regA)
	}
	expA, err := time.Parse(time.RFC3339, regA.ExpiresAt)
	if err != nil {
		t.Fatalf("invalid alice expiresAt %q: %v", regA.ExpiresAt, err)
	}
	if rem := time.Until(expA); rem < 29*24*time.Hour || rem > 31*24*time.Hour {
		t.Fatalf("expected ~30d TTL for alice, got %v", rem)
	}

	// Verify .tymp-sessions.json exists, stores SHA-256 hash only, NEVER raw token
	sessPath := filepath.Join(ws, ".tymp-sessions.json")
	rawSess, err := os.ReadFile(sessPath)
	if err != nil {
		t.Fatalf("expected .tymp-sessions.json: %v", err)
	}
	if strings.Contains(string(rawSess), regA.Token) {
		t.Fatal(".tymp-sessions.json must never contain raw bearer token")
	}
	if !strings.Contains(string(rawSess), auth.HashToken(regA.Token)) {
		t.Fatal(".tymp-sessions.json missing alice token SHA-256 hash")
	}

	// SafePath blocks .tymp-sessions.json and .tmp for both regular user and admin
	for _, reserved := range []string{".tymp-sessions.json", ".tymp-sessions.json.tmp"} {
		if rec := doRec(h1, http.MethodGet, "/api/v1/file?path="+reserved+"&raw=1", "10.9.1.1", regA.Token, ""); rec.Code != 403 {
			t.Fatalf("alice reading %s expected 403, got %d", reserved, rec.Code)
		}
		if rec := doRec(h1, http.MethodGet, "/api/v1/file?path="+reserved+"&raw=1", "10.9.1.9", "tymp-admin-static-token-test", ""); rec.Code != 403 {
			t.Fatalf("admin reading %s expected 403, got %d", reserved, rec.Code)
		}
	}

	// 2. Bob registers with rememberMe=false -> ~24h memory-only session
	rRegB := doRec(h1, http.MethodPost, "/api/v1/auth/register", "10.9.1.2", "",
		`{"username":"bob","password":"bob-password","mode":"token","rememberMe":false}`)
	if rRegB.Code != 200 {
		t.Fatalf("bob register failed: %d %s", rRegB.Code, rRegB.Body.String())
	}
	var regB struct {
		Token      string `json:"token"`
		RememberMe bool   `json:"rememberMe"`
		ExpiresAt  string `json:"expiresAt"`
	}
	_ = json.Unmarshal(rRegB.Body.Bytes(), &regB)
	if regB.RememberMe || regB.Token == "" {
		t.Fatalf("unexpected bob payload: %+v", regB)
	}
	expB, err := time.Parse(time.RFC3339, regB.ExpiresAt)
	if err != nil {
		t.Fatalf("invalid bob expiresAt %q: %v", regB.ExpiresAt, err)
	}
	if rem := time.Until(expB); rem < 23*time.Hour || rem > 25*time.Hour {
		t.Fatalf("expected ~24h TTL for bob, got %v", rem)
	}

	// 3. Full server restart -> alice's SAME token still works; bob's token is rejected (401)
	_, hs2 := newMultiUserServer(t, ws, adminPass, inviteTok, false)
	h2 := hs2.Handler()

	rStatA := doRec(h2, http.MethodGet, "/api/v1/auth/status", "10.9.2.1", regA.Token, "")
	if rStatA.Code != 200 {
		t.Fatalf("alice status after restart failed: %d %s", rStatA.Code, rStatA.Body.String())
	}
	var statA struct {
		Authenticated bool   `json:"authenticated"`
		Username      string `json:"username"`
		RememberMe    bool   `json:"rememberMe"`
		AIAccess      bool   `json:"aiAccess"`
		ExpiresAt     string `json:"expiresAt"`
	}
	_ = json.Unmarshal(rStatA.Body.Bytes(), &statA)
	if !statA.Authenticated || statA.Username != "alice" || !statA.RememberMe || statA.AIAccess || statA.ExpiresAt == "" {
		t.Fatalf("unexpected alice status after restart: %+v", statA)
	}
	if rec := doRec(h2, http.MethodGet, "/api/v1/files", "10.9.2.1", regA.Token, ""); rec.Code != 200 {
		t.Fatalf("alice /files after restart expected 200, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := doRec(h2, http.MethodGet, "/api/v1/files", "10.9.2.2", regB.Token, ""); rec.Code != 401 {
		t.Fatalf("bob non-remembered token expected 401 after restart, got %d", rec.Code)
	}

	// 4. Alice redeems invite code -> restart #3 -> same token now has aiAccess=true
	if rec := doRec(h2, http.MethodPost, "/api/v1/auth/redeem-invite", "10.9.2.1", regA.Token,
		`{"inviteCode":"`+inviteTok+`"}`); rec.Code != 200 {
		t.Fatalf("alice redeem invite failed: %d %s", rec.Code, rec.Body.String())
	}
	_, hs3 := newMultiUserServer(t, ws, adminPass, inviteTok, false)
	h3 := hs3.Handler()
	rStatA3 := doRec(h3, http.MethodGet, "/api/v1/auth/status", "10.9.3.1", regA.Token, "")
	if rStatA3.Code != 200 || !strings.Contains(rStatA3.Body.String(), `"aiAccess":true`) {
		t.Fatalf("alice persisted session expected aiAccess=true after restart: %d %s", rStatA3.Code, rStatA3.Body.String())
	}

	// 5. Alice logs out -> restart #4 -> token is permanently revoked (401)
	if rec := doRec(h3, http.MethodPost, "/api/v1/auth/logout", "10.9.3.1", regA.Token, ""); rec.Code != 200 {
		t.Fatalf("alice logout failed: %d %s", rec.Code, rec.Body.String())
	}
	_, hs4 := newMultiUserServer(t, ws, adminPass, inviteTok, false)
	h4 := hs4.Handler()
	if rec := doRec(h4, http.MethodGet, "/api/v1/files", "10.9.4.1", regA.Token, ""); rec.Code != 401 {
		t.Fatalf("alice logged-out token expected 401 after restart, got %d", rec.Code)
	}
}

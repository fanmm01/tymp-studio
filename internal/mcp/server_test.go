package mcp_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tymp-studio/internal/mcp"
)

const minimalScoreV1 = `Test Song by Composer
instruments:PNO
#timestamp:     |||   .   .   .   |
{ |4/4 |=C |vb120||
chords:          ||C               |
melody >4        ||1   2   3   4   |
#timestamp:     |||   .   .   .   |
(-PNO- >3        ||1       5       |
}                ||
`

const minimalScoreDraftV2 = `Test Song by Composer
instruments:PNO
#timestamp:     |||   .   .   .   |
{ |4/4 |=C |vb120||
chords:          ||C       G       |
melody >4        ||1   3   5   3   |
#timestamp:     |||   .   .   .   |
(-PNO- >3        ||1       5       |
(-PNO- >4        ||@l6^3           |
}                ||
`

func shaHex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestEmbeddedDocsRuleMatchesRoot(t *testing.T) {
	rootBytes, err := os.ReadFile(filepath.Join("..", "..", "docs_rule.md"))
	if err != nil {
		t.Fatalf("read root docs_rule.md: %v", err)
	}
	want := strings.ReplaceAll(string(rootBytes), "\r\n", "\n")
	got := strings.ReplaceAll(mcp.EmbeddedDocsRule(), "\r\n", "\n")
	if got != want {
		t.Fatalf("embedded internal/mcp/docs_rule.md drifted from root docs_rule.md (embedded=%d B, root=%d B)", len(got), len(want))
	}
}

func TestLookupRuleTOCAndQueries(t *testing.T) {
	toc := mcp.LookupRule("", "")
	if !strings.Contains(toc, "[4.3]") || !strings.Contains(toc, "[7]") || !strings.Contains(toc, "[B]") {
		t.Fatalf("expected TOC entries [4.3], [7], [B], got:\n%s", toc)
	}

	sec43 := mcp.LookupRule("§4.3", "")
	if !strings.Contains(sec43, "八度判断规则") || !strings.Contains(sec43, "4_(6,7,8)") {
		t.Fatalf("expected §4.3 octave table, got:\n%s", sec43)
	}

	sec7 := mcp.LookupRule("7", "")
	if !strings.Contains(sec7, "增三和弦") || !strings.Contains(sec7, "半减七和弦") {
		t.Fatalf("expected §7 chord quality quirks, got:\n%s", sec7)
	}

	qHit := mcp.LookupRule("", "min7")
	if !strings.Contains(qHit, "半减七") {
		t.Fatalf("expected keyword search for min7 to hit half-diminished rule, got:\n%s", qHit)
	}

	qAt := mcp.LookupRule("", "@l13")
	if !strings.Contains(qAt, "平行和声") {
		t.Fatalf("expected keyword search for @l13 to hit §4.7, got:\n%s", qAt)
	}
}

func TestMCPValidatePatchLinesAndDraftConsistency(t *testing.T) {
	ws := t.TempDir()
	coreDir := strings.TrimSpace(os.Getenv("TYMP_CORE_DIR"))
	if coreDir == "" {
		var err error
		coreDir, err = filepath.Abs(filepath.Join("..", "..", "core"))
		if err != nil {
			t.Fatal(err)
		}
	}
	scorePath := filepath.Join(ws, "song.tymp")
	if err := os.WriteFile(scorePath, []byte(minimalScoreV1), 0o644); err != nil {
		t.Fatal(err)
	}
	diskSHA := shaHex(minimalScoreV1)

	const secretTok = "internal-test-secret"
	var stagedProps []map[string]any
	stagingSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Tymp-Internal-Token") != secretTok {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/internal/ai/draft":
			if r.URL.Query().Get("turnId") != "turn_draft_1" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"turnId":          "turn_draft_1",
				"workspaceRoot":   ws,
				"filePath":        "song.tymp",
				"content":         minimalScoreDraftV2,
				"hasUnsavedDraft": true,
				"diskSha256":      diskSHA,
				"diskMissing":     false,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/internal/ai/proposals":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			stagedProps = append(stagedProps, body)
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "prop_1", "status": "pending"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer stagingSrv.Close()

	// 1. patch-review session reads unsaved draft v2 instead of stale disk v1
	sess, err := mcp.NewSession(mcp.ServerOptions{
		WorkspaceDir: ws,
		CoreDir:      coreDir,
		Permission:   "patch-review",
		TurnID:       "turn_draft_1",
		StagingURL:   stagingSrv.URL,
		Token:        secretTok,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()

	sumTxt, isErr := sess.CallTool("tymp_get_score_summary", map[string]any{"path": "song.tymp"})
	if isErr {
		t.Fatalf("tymp_get_score_summary error: %s", sumTxt)
	}
	var sumObj map[string]any
	if err := json.Unmarshal([]byte(sumTxt), &sumObj); err != nil {
		t.Fatalf("parse summary json: %v", err)
	}
	if sumObj["source"] != "unsaved-draft" {
		t.Fatalf("expected source=unsaved-draft, got %v", sumObj["source"])
	}

	regTxt, isErr := sess.CallTool("tymp_read_region", map[string]any{"path": "song.tymp", "startLine": 5, "endLine": 6})
	if isErr || !strings.Contains(regTxt, "1   3   5   3") || !strings.Contains(regTxt, "source=unsaved-draft") {
		t.Fatalf("expected unsaved draft melody in read_region, got isErr=%v text=\n%s", isErr, regTxt)
	}

	// 2. tymp_validate checks live draft by path AND inline candidate content without proposing/writing
	valPathTxt, isErr := sess.CallTool("tymp_validate", map[string]any{"path": "song.tymp"})
	if isErr || !strings.Contains(valPathTxt, `"ok": true`) || !strings.Contains(valPathTxt, `"source": "unsaved-draft"`) {
		t.Fatalf("expected valid path check on unsaved draft, got isErr=%v:\n%s", isErr, valPathTxt)
	}
	valInlineTxt, isErr := sess.CallTool("tymp_validate", map[string]any{"content": minimalScoreV1})
	if isErr || !strings.Contains(valInlineTxt, `"ok": true`) || !strings.Contains(valInlineTxt, `"source": "inline"`) {
		t.Fatalf("expected valid inline check, got isErr=%v:\n%s", isErr, valInlineTxt)
	}

	// 3. tymp_patch_lines rejects wrong expectedOldText
	badTxt, isErr := sess.CallTool("tymp_patch_lines", map[string]any{
		"path":            "song.tymp",
		"startLine":       6,
		"endLine":         6,
		"expectedOldText": "melody >4        ||1   2   3   4   |", // stale disk line!
		"newText":         "melody >4        ||5   5   6   5   |",
	})
	if !isErr || !strings.Contains(badTxt, "expectedOldText") {
		t.Fatalf("expected expectedOldText mismatch rejection, got isErr=%v text=%s", isErr, badTxt)
	}
	if len(stagedProps) != 0 {
		t.Fatalf("expected 0 staged proposals after mismatch, got %d", len(stagedProps))
	}

	// 4. tymp_patch_lines rejects applyDirect=true in patch-review mode
	denyDirect, isErr := sess.CallTool("tymp_patch_lines", map[string]any{
		"path":        "song.tymp",
		"startLine":   6,
		"endLine":     6,
		"newText":     "melody >4        ||5   5   6   5   |",
		"applyDirect": true,
	})
	if !isErr || !strings.Contains(denyDirect, "forbidden") {
		t.Fatalf("expected applyDirect forbidden in patch-review, got isErr=%v text=%s", isErr, denyDirect)
	}

	// 5. tymp_patch_lines happy path stages proposal with originalText=draftV2 & baseSha256=diskSHA
	okTxt, isErr := sess.CallTool("tymp_patch_lines", map[string]any{
		"path":            "song.tymp",
		"startLine":       6,
		"endLine":         6,
		"expectedOldText": "melody >4        ||1   3   5   3   |",
		"newText":         "melody >4        ||1   3   5   6   |",
		"explanation":     "raise beat 4 to 6",
	})
	if isErr {
		t.Fatalf("tymp_patch_lines failed: %s", okTxt)
	}
	if len(stagedProps) != 1 {
		t.Fatalf("expected 1 staged proposal, got %d", len(stagedProps))
	}
	p := stagedProps[0]
	if p["originalText"] != minimalScoreDraftV2 {
		t.Fatalf("expected proposal originalText to equal unsaved draft v2")
	}
	if p["baseSha256"] != diskSHA {
		t.Fatalf("expected proposal baseSha256=%s (disk baseline), got %v", diskSHA, p["baseSha256"])
	}
	if propStr, _ := p["proposedText"].(string); !strings.Contains(propStr, "1   3   5   6") || !strings.Contains(propStr, "C       G") {
		t.Fatalf("proposedText lost draft edits or patch:\n%s", propStr)
	}

	// 6. Pure insertion (endLine = startLine - 1) above line 6 warns about shifted @l6^3 -> @l7^3
	insTxt, isErr := sess.CallTool("tymp_patch_lines", map[string]any{
		"path":        "song.tymp",
		"startLine":   5,
		"endLine":     4,
		"newText":     "                 ||                |",
		"explanation": "insert blank aux line before chords",
	})
	if isErr {
		t.Fatalf("tymp_patch_lines insert failed: %s", insTxt)
	}
	if !strings.Contains(insTxt, `"lineDelta": 1`) || !strings.Contains(insTxt, `"@l7^3"`) {
		t.Fatalf("expected @l6^3 -> @l7^3 shift warning, got:\n%s", insTxt)
	}

	// Verify disk file stayed untouched throughout patch-review
	diskNow, _ := os.ReadFile(scorePath)
	if string(diskNow) != minimalScoreV1 {
		t.Fatalf("disk file mutated unexpectedly during patch-review")
	}

	// 7. plan mode hides mutating tools and exposes tymp_get_rule & tymp_validate
	planSess, err := mcp.NewSession(mcp.ServerOptions{
		WorkspaceDir: ws,
		CoreDir:      coreDir,
		Permission:   "plan",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer planSess.Close()
	toolNames := map[string]bool{}
	for _, td := range planSess.ListTools() {
		if n, _ := td["name"].(string); n != "" {
			toolNames[n] = true
		}
	}
	if !toolNames["tymp_get_rule"] || !toolNames["tymp_validate"] {
		t.Fatalf("expected tymp_get_rule and tymp_validate in plan mode: %v", toolNames)
	}
	if toolNames["tymp_patch_lines"] || toolNames["tymp_propose_patch"] || toolNames["tymp_apply_patch_direct"] {
		t.Fatalf("mutating tools exposed in plan mode: %v", toolNames)
	}

	// 8. workspace-auto applyDirect writes patched draft to disk & subsequent reads see disk
	autoSess, err := mcp.NewSession(mcp.ServerOptions{
		WorkspaceDir: ws,
		CoreDir:      coreDir,
		Permission:   "workspace-auto",
		TurnID:       "turn_draft_1",
		StagingURL:   stagingSrv.URL,
		Token:        secretTok,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer autoSess.Close()
	dirTxt, isErr := autoSess.CallTool("tymp_patch_lines", map[string]any{
		"path":        "song.tymp",
		"startLine":   6,
		"endLine":     6,
		"newText":     "melody >4        ||5   3   2   1   |",
		"applyDirect": true,
	})
	if isErr || !strings.Contains(dirTxt, `"mode": "direct"`) {
		t.Fatalf("direct line patch failed: isErr=%v txt=%s", isErr, dirTxt)
	}
	diskAfter, _ := os.ReadFile(scorePath)
	if !strings.Contains(string(diskAfter), "5   3   2   1") || !strings.Contains(string(diskAfter), "C       G") {
		t.Fatalf("disk after direct patch missing patch or draft chords:\n%s", string(diskAfter))
	}
	regAfter, isErr := autoSess.CallTool("tymp_read_region", map[string]any{"path": "song.tymp", "startLine": 6, "endLine": 6})
	if isErr || !strings.Contains(regAfter, "source=disk") || !strings.Contains(regAfter, "5   3   2   1") {
		t.Fatalf("expected read_region after direct write to read new disk version, got:\n%s", regAfter)
	}

	// 9. JSON-RPC stdio ServeIO round-trip
	inBuf := strings.NewReader(
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}` + "\n" +
			`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tymp_get_rule","arguments":{"section":"7"}}}` + "\n",
	)
	var outBuf bytes.Buffer
	if err := planSess.ServeIO(inBuf, &outBuf); err != nil {
		t.Fatalf("ServeIO error: %v", err)
	}
	if !strings.Contains(outBuf.String(), `"version":"1.1.0"`) || !strings.Contains(outBuf.String(), "增三和弦") {
		t.Fatalf("unexpected ServeIO output:\n%s", outBuf.String())
	}
}

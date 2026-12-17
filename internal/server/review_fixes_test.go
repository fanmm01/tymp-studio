package server_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/server"
	"tymp-studio/internal/sv2"
)

func serverTestCoreDir(t *testing.T) string {
	t.Helper()
	if env := strings.TrimSpace(os.Getenv("TYMP_CORE_DIR")); env != "" {
		abs, err := filepath.Abs(env)
		if err != nil {
			t.Fatal(err)
		}
		return abs
	}
	coreDir, err := filepath.Abs(filepath.Join("..", "..", "core"))
	if err != nil {
		t.Fatal(err)
	}
	return coreDir
}

func newTestServer(t *testing.T) (*app.Service, *httptest.Server, string) {
	t.Helper()
	ws := t.TempDir()
	coreDir := serverTestCoreDir(t)
	svc, err := app.NewService(app.Options{
		WorkspaceDir: ws,
		CoreDir:      coreDir,
		IsDesktop:    true,
		AuthConfig:   auth.Config{Enabled: false, BindAddr: "127.0.0.1:0"},
	})
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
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

func doJSON(t *testing.T, client *http.Client, method, url string, body any) (*http.Response, []byte) {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, url, err)
	}
	data, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	return resp, data
}

const sampleScore = `Demo by Author
instruments:PNO
   { |4/4 |=C |vb120 }||                |
               /*LV*/ *4||1   2   3   4   |
                       }||                |
`

// #1: Creating a score with an existing path must fail atomically with 409 and leave original bytes + snapshots untouched.
func TestCreateScoreDuplicateRejected409(t *testing.T) {
	svc, ts, ws := newTestServer(t)
	orig := sampleScore + "//ORIGINAL-MARKER\n"
	if _, err := svc.Store.CreateExclusive("song.tymp", orig); err != nil {
		t.Fatal(err)
	}

	resp, data := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/file/new", map[string]any{
		"path": "song.tymp",
		"spec": map[string]any{
			"title": "OverwriteAttempt", "author": "X", "key": "C",
			"beats": 4, "beatType": 4, "tempo": 120, "accu": 4, "measures": 4,
			"melodyOct": 4,
		},
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for duplicate create, got %d: %s", resp.StatusCode, string(data))
	}

	diskBytes, err := os.ReadFile(filepath.Join(ws, "song.tymp"))
	if err != nil {
		t.Fatal(err)
	}
	if string(diskBytes) != orig {
		t.Fatalf("original file overwritten! got %q", string(diskBytes))
	}
	snaps, err := svc.Store.ListSnapshots("song.tymp")
	if err != nil {
		t.Fatal(err)
	}
	if len(snaps) != 0 {
		t.Fatalf("expected 0 snapshots after rejected duplicate create, got %d", len(snaps))
	}
}

// #4 & #9: Optimistic SHA-256 lock + workspaceRoot check on PUT /api/v1/file.
func TestSaveConflictAndWorkspaceMismatch(t *testing.T) {
	svc, ts, ws1 := newTestServer(t)
	sha1, err := svc.Store.CreateExclusive("shared.tymp", sampleScore)
	if err != nil {
		t.Fatal(err)
	}

	// Client A saves cleanly using sha1
	vA := sampleScore + "//edit-A\n"
	respA, bodyA := doJSON(t, ts.Client(), http.MethodPut, ts.URL+"/api/v1/file", map[string]any{
		"path":           "shared.tymp",
		"content":        vA,
		"expectedSha256": sha1,
		"workspaceRoot":  ws1,
		"reason":         "tabA",
	})
	if respA.StatusCode != http.StatusOK {
		t.Fatalf("client A expected 200, got %d: %s", respA.StatusCode, string(bodyA))
	}
	var outA struct {
		SHA256 string `json:"sha256"`
	}
	_ = json.Unmarshal(bodyA, &outA)

	// Client B attempts save with stale sha1 -> must get 409 and keep A's bytes on disk
	vB := sampleScore + "//edit-B\n"
	respB, bodyB := doJSON(t, ts.Client(), http.MethodPut, ts.URL+"/api/v1/file", map[string]any{
		"path":           "shared.tymp",
		"content":        vB,
		"expectedSha256": sha1,
		"workspaceRoot":  ws1,
		"reason":         "tabB",
	})
	if respB.StatusCode != http.StatusConflict {
		t.Fatalf("client B expected 409 Conflict, got %d: %s", respB.StatusCode, string(bodyB))
	}
	var errB struct {
		Code          string `json:"code"`
		CurrentSHA256 string `json:"currentSha256"`
	}
	_ = json.Unmarshal(bodyB, &errB)
	if errB.Code != "conflict" || errB.CurrentSHA256 != outA.SHA256 {
		t.Fatalf("unexpected conflict payload: %+v (want sha=%s)", errB, outA.SHA256)
	}
	gotDisk, _ := os.ReadFile(filepath.Join(ws1, "shared.tymp"))
	if string(gotDisk) != vA {
		t.Fatalf("expected disk to retain client A edit, got %q", string(gotDisk))
	}

	// Force overwrite succeeds and preserves A in snapshot history
	respForce, bodyForce := doJSON(t, ts.Client(), http.MethodPut, ts.URL+"/api/v1/file", map[string]any{
		"path":           "shared.tymp",
		"content":        vB,
		"expectedSha256": sha1,
		"workspaceRoot":  ws1,
		"force":          true,
		"reason":         "force-tabB",
	})
	if respForce.StatusCode != http.StatusOK {
		t.Fatalf("force overwrite expected 200, got %d: %s", respForce.StatusCode, string(bodyForce))
	}
	gotDisk, _ = os.ReadFile(filepath.Join(ws1, "shared.tymp"))
	if string(gotDisk) != vB {
		t.Fatalf("expected disk to have client B edit after force, got %q", string(gotDisk))
	}

	// Switch to an empty second workspace; stale workspaceRoot must be rejected with 409 and NOT create file in ws2
	ws2 := t.TempDir()
	if _, err := svc.SwitchWorkspace(ws2); err != nil {
		t.Fatal(err)
	}
	respStaleWS, bodyStaleWS := doJSON(t, ts.Client(), http.MethodPut, ts.URL+"/api/v1/file", map[string]any{
		"path":          "shared.tymp",
		"content":       "//leaked-into-ws2\n",
		"workspaceRoot": ws1,
		"reason":        "stale-ws",
	})
	if respStaleWS.StatusCode != http.StatusConflict {
		t.Fatalf("stale workspaceRoot expected 409, got %d: %s", respStaleWS.StatusCode, string(bodyStaleWS))
	}
	if _, err := os.Stat(filepath.Join(ws2, "shared.tymp")); !os.IsNotExist(err) {
		t.Fatalf("stale save leaked file into new workspace %s!", ws2)
	}
}

// #5: AI patch proposal rejects stale base SHA (after manual edit) and wrong workspace, staying pending until write succeeds.
func TestAIProposalCASAndWorkspaceGuard(t *testing.T) {
	svc, ts, ws1 := newTestServer(t)
	if _, err := svc.Store.CreateExclusive("tune.tymp", sampleScore); err != nil {
		t.Fatal(err)
	}
	proposed := strings.Replace(sampleScore, "1   ", "5   ", 1)
	prop, err := svc.AI.RegisterProposal(&ai.PatchProposal{
		FilePath:     "tune.tymp",
		Explanation:  "change first note",
		OriginalText: sampleScore,
		ProposedText: proposed,
	})
	if err != nil {
		t.Fatalf("RegisterProposal failed: %v", err)
	}

	// Manual edit after proposal registration
	manual := strings.Replace(sampleScore, "4   ", "6   ", 1)
	if _, err := svc.Store.AtomicWrite("tune.tymp", manual, true, "manual"); err != nil {
		t.Fatal(err)
	}

	resp, body := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/ai/proposals/"+prop.ID+"/accept", nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 when accepting stale AI proposal, got %d: %s", resp.StatusCode, string(body))
	}
	diskBytes, _ := os.ReadFile(filepath.Join(ws1, "tune.tymp"))
	if string(diskBytes) != manual {
		t.Fatalf("manual edit was overwritten by stale AI proposal! got %q", string(diskBytes))
	}
	// Proposal must still be pending (never marked accepted before write!):
	// restoring the original baseline allows accepting it cleanly with 200 OK.
	if _, err := svc.Store.AtomicWrite("tune.tymp", sampleScore, false, "revert"); err != nil {
		t.Fatal(err)
	}
	respRetry, retryBody := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/ai/proposals/"+prop.ID+"/accept", nil)
	if respRetry.StatusCode != http.StatusOK {
		t.Fatalf("expected previously-conflicted proposal to stay pending and succeed after revert, got %d: %s", respRetry.StatusCode, string(retryBody))
	}
	if _, err := svc.Store.AtomicWrite("tune.tymp", manual, false, "prep-ws2"); err != nil {
		t.Fatal(err)
	}

	// Register fresh proposal bound to ws1, switch to ws2 containing same-name file with identical content -> must reject 409
	prop2, err := svc.AI.RegisterProposal(&ai.PatchProposal{
		FilePath:     "tune.tymp",
		Explanation:  "ws1 bound patch",
		OriginalText: manual,
		ProposedText: proposed,
	})
	if err != nil {
		t.Fatal(err)
	}
	ws2 := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws2, "tune.tymp"), []byte(manual), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SwitchWorkspace(ws2); err != nil {
		t.Fatal(err)
	}
	resp2, body2 := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/ai/proposals/"+prop2.ID+"/accept", nil)
	if resp2.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 when accepting proposal after SwitchWorkspace, got %d: %s", resp2.StatusCode, string(body2))
	}
	ws2Disk, _ := os.ReadFile(filepath.Join(ws2, "tune.tymp"))
	if string(ws2Disk) != manual {
		t.Fatalf("ws2 file mutated by ws1 AI proposal!")
	}
}

// #10: Snapshot directory mapping must not collide between "a/b.tymp" and "a__b.tymp".
func TestSnapshotPathCollisionIsolated(t *testing.T) {
	svc, _, ws := newTestServer(t)
	if _, err := svc.Store.AtomicWrite("a/b.tymp", "nested-v1\n", true, "init"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Store.AtomicWrite("a/b.tymp", "nested-v2\n", true, "edit"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Store.AtomicWrite("a__b.tymp", "flat-v1\n", true, "init"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Store.AtomicWrite("a__b.tymp", "flat-v2\n", true, "edit"); err != nil {
		t.Fatal(err)
	}

	nestedSnaps, err := svc.Store.ListSnapshots("a/b.tymp")
	if err != nil || len(nestedSnaps) != 1 {
		t.Fatalf("expected 1 nested snap, got %d err=%v", len(nestedSnaps), err)
	}
	flatSnaps, err := svc.Store.ListSnapshots("a__b.tymp")
	if err != nil || len(flatSnaps) != 1 {
		t.Fatalf("expected 1 flat snap, got %d err=%v", len(flatSnaps), err)
	}

	// Restoring a/b.tymp's snapshot under a__b.tymp must NOT yield nested-v1
	if restored, err := svc.Store.RestoreSnapshot("a__b.tymp", nestedSnaps[0].ID); err == nil && restored == "nested-v1\n" {
		t.Fatalf("CROSS-FILE SNAPSHOT LEAK: a__b.tymp restored a/b.tymp content!")
	}
	gotFlat, err := svc.Store.RestoreSnapshot("a__b.tymp", flatSnaps[0].ID)
	if err != nil || gotFlat != "flat-v1\n" {
		t.Fatalf("expected flat-v1, got %q err=%v", gotFlat, err)
	}

	// Simulate an ambiguous legacy directory .tymp-history/a__b.tymp when both files exist: must NOT bleed into either
	legacyDir := filepath.Join(ws, ".tymp-history", "a__b.tymp")
	if err := os.MkdirAll(legacyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "20200101_000000_legacy.snap"), []byte("ambiguous-old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	flatSnaps2, err := svc.Store.ListSnapshots("a__b.tymp")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range flatSnaps2 {
		if strings.Contains(s.ID, "legacy") {
			t.Fatalf("ambiguous legacy snapshot should not be exposed: %+v", s)
		}
	}
}

// #13: Uploads strictly larger than 64 MiB must return 413 Payload Too Large for BOTH raw binary and multipart, with no truncated file written.
func TestImportRejectsOver64MiB(t *testing.T) {
	_, ts, ws := newTestServer(t)
	const overSize = (64 << 20) + 8 // 67,108,872 bytes

	// 1) Raw binary path (streamed via io.LimitReader over zero/pattern reader to stay light on RAM)
	pr, pw := io.Pipe()
	go func() {
		chunk := bytes.Repeat([]byte("a"), 1<<20)
		rem := overSize
		for rem > 0 {
			n := len(chunk)
			if rem < n {
				n = rem
			}
			if _, err := pw.Write(chunk[:n]); err != nil {
				return
			}
			rem -= n
		}
		_ = pw.Close()
	}()
	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/import", pr)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-Filename", "huge_raw.tymp")
	resp, err := ts.Client().Do(req)
	_ = pr.Close()
	if err != nil {
		t.Fatalf("raw upload request error: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("raw binary >64 MiB expected 413, got %d", resp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(ws, "huge_raw.tymp")); !os.IsNotExist(err) {
		t.Fatalf("truncated huge_raw.tymp was written to workspace!")
	}

	// 2) Multipart path
	mpr, mpw := io.Pipe()
	mw := multipart.NewWriter(mpw)
	go func() {
		part, err := mw.CreateFormFile("file", "huge_mp.tymp")
		if err != nil {
			_ = mpw.CloseWithError(err)
			return
		}
		chunk := bytes.Repeat([]byte("b"), 1<<20)
		rem := overSize
		for rem > 0 {
			n := len(chunk)
			if rem < n {
				n = rem
			}
			if _, err := part.Write(chunk[:n]); err != nil {
				_ = mpw.CloseWithError(err)
				return
			}
			rem -= n
		}
		_ = mw.Close()
		_ = mpw.Close()
	}()
	mreq, err := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/import", mpr)
	if err != nil {
		t.Fatal(err)
	}
	mreq.Header.Set("Content-Type", mw.FormDataContentType())
	mresp, err := ts.Client().Do(mreq)
	_ = mpr.Close()
	if err != nil {
		t.Fatalf("multipart upload request error: %v", err)
	}
	_, _ = io.ReadAll(mresp.Body)
	mresp.Body.Close()
	if mresp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("multipart >64 MiB expected 413, got %d", mresp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(ws, "huge_mp.tymp")); !os.IsNotExist(err) {
		t.Fatalf("truncated huge_mp.tymp was written to workspace!")
	}
}

// #14: Multi-work MusicXML export returns .zip with all works by default, and selects single work when workIdx is set.
func TestMultiWorkMusicXMLExport(t *testing.T) {
	_, ts, _ := newTestServer(t)
	twoWorks := "FirstWork by Alice\n" +
		"instruments:PNO\n" +
		"   { |4/4 |=C |vb120 }||                |\n" +
		"                    *4||1   2   3   4   |\n" +
		"                     }||                |\n" +
		"\n" +
		"SecondWork by Bob\n" +
		"instruments:PNO\n" +
		"   { |3/4 |=G |vb96  }||            |\n" +
		"                    *4||5   6   7   |\n" +
		"                     }||            |\n"
	// Default (omitted workIdx) -> application/zip containing both works
	respAll, zipBytes := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/export", map[string]any{
		"srcPath":  "suite.tymp",
		"content":  twoWorks,
		"download": true,
		"request":  map[string]any{"format": "musicxml"},
	})
	if respAll.StatusCode != http.StatusOK {
		t.Fatalf("multi-work zip export failed %d: %s", respAll.StatusCode, string(zipBytes))
	}
	if ct := respAll.Header.Get("Content-Type"); !strings.Contains(ct, "application/zip") {
		t.Fatalf("expected application/zip, got %q", ct)
	}
	if cd := respAll.Header.Get("Content-Disposition"); !strings.Contains(strings.ToLower(cd), ".zip") {
		t.Fatalf("expected .zip Content-Disposition, got %q", cd)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("invalid zip returned: %v", err)
	}
	if len(zr.File) != 2 {
		t.Fatalf("expected 2 MusicXML entries in zip, got %d", len(zr.File))
	}
	var joined strings.Builder
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		joined.Write(b)
	}
	if !strings.Contains(joined.String(), "FirstWork") || !strings.Contains(joined.String(), "SecondWork") {
		t.Fatalf("zip missing one of the two work titles")
	}

	// Explicit workIdx=1 -> single XML for SecondWork
	respOne, xmlBytes := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/export", map[string]any{
		"srcPath":  "suite.tymp",
		"content":  twoWorks,
		"download": true,
		"request":  map[string]any{"format": "musicxml", "workIdx": 1},
	})
	if respOne.StatusCode != http.StatusOK {
		t.Fatalf("single work export failed %d: %s", respOne.StatusCode, string(xmlBytes))
	}
	if !strings.Contains(string(xmlBytes), "SecondWork") || strings.Contains(string(xmlBytes), "FirstWork") {
		t.Fatalf("expected only SecondWork XML, got snippet: %.200s", string(xmlBytes))
	}

	// Multi-work jianpu-svg and svp also auto-bundle all works into .zip when allWorks / omitted workIdx
	for _, fmtName := range []string{"jianpu-svg", "svp"} {
		respZip, zb := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/export", map[string]any{
			"srcPath":  "suite.tymp",
			"content":  twoWorks,
			"download": true,
			"request":  map[string]any{"format": fmtName, "allWorks": true},
		})
		if respZip.StatusCode != http.StatusOK {
			t.Fatalf("multi-work %s zip export failed %d: %s", fmtName, respZip.StatusCode, string(zb))
		}
		if ct := respZip.Header.Get("Content-Type"); !strings.Contains(ct, "application/zip") {
			t.Fatalf("%s expected application/zip, got %q", fmtName, ct)
		}
		z2, err := zip.NewReader(bytes.NewReader(zb), int64(len(zb)))
		if err != nil || len(z2.File) != 2 {
			t.Fatalf("%s expected 2 entries in zip, got %d err=%v", fmtName, len(z2.File), err)
		}
	}
}

// #15: Built-in SMF writer emits sequential tuplet note ticks (0, 160, 320) and mid-score |vb60 tempo events (tick 960).
func TestBuildSMFTupletsAndTempoDirections(t *testing.T) {
	svc, _, _ := newTestServer(t)
	score := "SMFCheck by Tester\n" +
		"instruments:PNO\n" +
		"   { |4/4 |=C |vb120 }||        |vb60       |\n" +
		"                    *4||[123]   5   6       |\n" +
		"                     }||                    |\n"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	astRaw, err := svc.Engine.ParseAST(ctx, score, false)
	if err != nil {
		t.Fatalf("ParseAST failed: %v", err)
	}
	smf, err := converter.BuildSMFFromAST(astRaw)
	if err != nil {
		t.Fatalf("BuildSMFFromAST failed: %v", err)
	}

	type noteEv struct {
		tick int
		on   bool
		midi byte
	}
	type tempoEv struct {
		tick int
		bpm  int
	}
	var notes []noteEv
	var tempos []tempoEv

	// Parse standard MIDI chunks (480 PPQN)
	pos := 14 // skip MThd (4+4+6)
	for trackIdx := 0; pos+8 <= len(smf); trackIdx++ {
		if string(smf[pos:pos+4]) != "MTrk" {
			t.Fatalf("expected MTrk at %d, got %q", pos, string(smf[pos:pos+4]))
		}
		tlen := int(binary.BigEndian.Uint32(smf[pos+4 : pos+8]))
		end := pos + 8 + tlen
		p := pos + 8
		absTick := 0
		for p < end {
			// VLQ delta
			delta := 0
			for {
				b := smf[p]
				p++
				delta = (delta << 7) | int(b&0x7f)
				if b&0x80 == 0 {
					break
				}
			}
			absTick += delta
			st := smf[p]
			p++
			if st == 0xFF {
				metaType := smf[p]
				p++
				mlen := 0
				for {
					b := smf[p]
					p++
					mlen = (mlen << 7) | int(b&0x7f)
					if b&0x80 == 0 {
						break
					}
				}
				if metaType == 0x51 && mlen == 3 {
					mpq := int(smf[p])<<16 | int(smf[p+1])<<8 | int(smf[p+2])
					bpm := (60_000_000 + mpq/2) / mpq
					tempos = append(tempos, tempoEv{tick: absTick, bpm: bpm})
				}
				p += mlen
			} else if st&0xF0 == 0x90 {
				midi, vel := smf[p], smf[p+1]
				p += 2
				notes = append(notes, noteEv{tick: absTick, on: vel > 0, midi: midi})
			} else if st&0xF0 == 0x80 {
				midi := smf[p]
				p += 2
				notes = append(notes, noteEv{tick: absTick, on: false, midi: midi})
			} else if st&0xF0 == 0xC0 || st&0xF0 == 0xD0 {
				p++
			} else {
				p += 2
			}
		}
		pos = end
	}

	// Verify triplet [123] starts at sequential ticks 0, 160, 320 and ends at 160, 320, 480
	var noteOns, noteOffs []int
	for _, ev := range notes {
		if ev.on {
			noteOns = append(noteOns, ev.tick)
		} else {
			noteOffs = append(noteOffs, ev.tick)
		}
	}
	if len(noteOns) < 3 || noteOns[0] != 0 || noteOns[1] != 160 || noteOns[2] != 320 {
		t.Fatalf("expected triplet Note On ticks [0 160 320 ...], got %v", noteOns)
	}
	if len(noteOffs) < 3 || noteOffs[0] != 160 || noteOffs[1] != 320 || noteOffs[2] != 480 {
		t.Fatalf("expected triplet Note Off ticks [160 320 480 ...], got %v", noteOffs)
	}

	// Verify tempos include 120 BPM at tick 0 and 60 BPM at tick 960 (col 8 * 120 ticks/col)
	has120, has60 := false, false
	for _, te := range tempos {
		if te.tick == 0 && te.bpm == 120 {
			has120 = true
		}
		if te.tick == 960 && te.bpm == 60 {
			has60 = true
		}
	}
	if !has120 || !has60 {
		t.Fatalf("expected tempos 120@0 and 60@960, got %+v", tempos)
	}
}

// #16: Fractional-column /32 meters (e.g. 5/32 = 2.5 cols) are rejected across C core, tympTools, and CreateScore; even /32 (6/32 = 3 cols) succeeds.
func TestFractionalMeterRejectedAndEven32Accepted(t *testing.T) {
	svc, ts, _ := newTestServer(t)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	// 1) C core diagnostic METER_UNSUPPORTED_FRAC on group-head { |5/32 } and inline |5/32
	badScore := "FracTest by Tester\n" +
		"instruments:PNO\n" +
		"   { |5/32 |=C |vb120 }||        |5/32   |\n" +
		"                     *4||1   2   3   4   |\n" +
		"                      }||                |\n"
	astRaw, err := svc.Engine.ParseAST(ctx, badScore, false)
	if err != nil {
		t.Fatalf("ParseAST failed: %v", err)
	}
	var parsed struct {
		Diagnostics []struct {
			Severity string `json:"severity"`
			Code     string `json:"code"`
		} `json:"diagnostics"`
		TimeSegs []struct {
			Beats    int `json:"beats"`
			BeatType int `json:"beatType"`
			Mcols    int `json:"mcols"`
		} `json:"timeSegs"`
	}
	if err := json.Unmarshal(astRaw, &parsed); err != nil {
		t.Fatal(err)
	}
	foundDiag := 0
	for _, d := range parsed.Diagnostics {
		if d.Code == "METER_UNSUPPORTED_FRAC" && d.Severity == "error" {
			foundDiag++
		}
	}
	if foundDiag < 2 {
		t.Fatalf("expected >=2 error METER_UNSUPPORTED_FRAC diagnostics (head + inline), got %+v", parsed.Diagnostics)
	}
	for _, seg := range parsed.TimeSegs {
		if seg.Beats == 5 && seg.BeatType == 32 {
			t.Fatalf("5/32 must not enter active timeSegs: %+v", parsed.TimeSegs)
		}
	}

	// 2) Even /32 (6/32 = 3 cols) is accepted cleanly
	good32 := "Even32 by Tester\n" +
		"instruments:PNO\n" +
		"   { |6/32 |=C |vb120 }||   |   |\n" +
		"                     *4||1  |2  |\n" +
		"                      }||   |   |\n"
	ast32, err := svc.Engine.ParseAST(ctx, good32, false)
	if err != nil {
		t.Fatalf("ParseAST 6/32 failed: %v", err)
	}
	parsed.Diagnostics = nil
	parsed.TimeSegs = nil
	if err := json.Unmarshal(ast32, &parsed); err != nil {
		t.Fatal(err)
	}
	for _, d := range parsed.Diagnostics {
		if d.Code == "METER_UNSUPPORTED_FRAC" {
			t.Fatalf("unexpected METER_UNSUPPORTED_FRAC for valid 6/32: %+v", parsed.Diagnostics)
		}
	}
	if len(parsed.TimeSegs) == 0 || parsed.TimeSegs[0].Mcols != 3 {
		t.Fatalf("expected 6/32 mcols=3, got %+v", parsed.TimeSegs)
	}

	// 3) tympTools remeter 1 5/32 must fail via /api/v1/tool
	respTool, toolBody := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/tool", map[string]any{
		"content": sampleScore,
		"subcmd":  "remeter",
		"args":    []string{"1", "5/32"},
	})
	if respTool.StatusCode == http.StatusOK {
		t.Fatalf("expected tympTools remeter 1 5/32 to fail, got 200: %s", string(toolBody))
	}

	// 4) CreateScore rejects 5/32 (HTTP 400)
	resp, _ := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/file/new", map[string]any{
		"path": "bad_meter.tymp",
		"spec": map[string]any{
			"title": "Bad", "author": "X", "key": "C",
			"beats": 5, "beatType": 32, "tempo": 120, "accu": 4, "measures": 4, "melodyOct": 4,
		},
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for 5/32 CreateScore, got %d", resp.StatusCode)
	}
	if err := engine.ValidateMeter(6, 32); err != nil {
		t.Fatalf("expected ValidateMeter(6, 32) nil, got %v", err)
	}
}

// #17: Compressed .mxl import selects rootfile from META-INF/container.xml rather than first arbitrary XML in ZIP.
func TestImportMXLRespectsContainerRootfile(t *testing.T) {
	_, ts, _ := newTestServer(t)

	decoyXML := `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><work><work-title>WRONG_DECOY</work-title></work>
<part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
<part id="P1"><measure number="1"><attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
<note><pitch><step>C</step><octave>4</octave></pitch><duration>16</duration><type>whole</type></note></measure></part></score-partwise>`

	realXML := `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><work><work-title>REAL_CONTAINER_TARGET</work-title></work>
<part-list><score-part id="P1"><part-name>Melody</part-name></score-part></part-list>
<part id="P1"><measure number="1"><attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
<note><pitch><step>G</step><octave>4</octave></pitch><duration>16</duration><type>whole</type></note></measure></part></score-partwise>`

	containerXML := `<?xml version="1.0" encoding="UTF-8"?>
<container><rootfiles>
  <rootfile full-path="scores/real.musicxml" media-type="application/vnd.recordare.musicxml+xml"/>
</rootfiles></container>`

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range []struct{ name, body string }{
		{"aaa_decoy.xml", decoyXML},
		{"META-INF/container.xml", containerXML},
		{"scores/real.musicxml", realXML},
	} {
		w, err := zw.Create(e.name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(e.body))
	}
	_ = zw.Close()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/v1/import", bytes.NewReader(buf.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-Filename", "container_test.mxl")
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("mxl import failed %d: %s", resp.StatusCode, string(body))
	}
	if !strings.Contains(string(body), "REAL_CONTAINER_TARGET") || strings.Contains(string(body), "WRONG_DECOY") {
		t.Fatalf("mxl import ignored META-INF/container.xml! response: %.400s", string(body))
	}
}

// #18: Concurrent / repeated ParseAST context cancellations do not panic, hang, or corrupt subsequent parses.
func TestEngineParseASTCancelRecovery(t *testing.T) {
	svc, _, _ := newTestServer(t)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), time.Duration(idx%3)*time.Millisecond)
			defer cancel()
			if idx%2 == 0 {
				cancel()
			}
			_, _ = svc.Engine.ParseAST(ctx, sampleScore, false)
		}(i)
	}
	wg.Wait()

	// Fresh parse must recover cleanly and return valid JSON
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	raw, err := svc.Engine.ParseAST(ctx, sampleScore, false)
	if err != nil {
		t.Fatalf("ParseAST failed to recover after cancellations: %v", err)
	}
	if !json.Valid(raw) || !strings.Contains(string(raw), "Demo") {
		t.Fatalf("unexpected recovered AST: %.200s", string(raw))
	}
}

// #19: SV2 PreparePush rejects duplicate target track indices (and invalid <= 0 indices) with HTTP 400.
func TestSV2PrepareRejectsDuplicateTrackTargets(t *testing.T) {
	svc, ts, _ := newTestServer(t)
	bridgeDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(bridgeDir, "hb_inst1.json"), []byte(`{"instance_id":"inst1","label":"SV2","online":true,"allow_eval":true}`), 0o644)
	svc.Sv2Bridge = sv2.NewBridgeClient(bridgeDir, svc.SvpExp)
	twoVocals := "Duet by Tester\n" +
		"instruments:Vocal\n" +
		"   { |4/4 |=C |vb120 }||                |\n" +
		"              /*LV*/ *4||1   2   3   4   |\n" +
		"             /*lyrics*/||啊啊啊啊\n" +
		"        [/*Harmony*/ *4||3   4   5   6   |\n" +
		"             /*lyrics*/||哦哦哦哦\n" +
		"                      }||                |\n"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := svc.Sv2Bridge.PreparePush(ctx, twoVocals, sv2.ExportOptions{VocalsOnly: true}, "inst1", "", []int{1, 1})
	if !errors.Is(err, sv2.ErrDuplicateTargetTrack) {
		t.Fatalf("expected ErrDuplicateTargetTrack, got %v", err)
	}
	_, errBad := svc.Sv2Bridge.PreparePush(ctx, twoVocals, sv2.ExportOptions{VocalsOnly: true}, "inst1", "", []int{0, 2})
	if !errors.Is(errBad, sv2.ErrInvalidTargetTrack) {
		t.Fatalf("expected ErrInvalidTargetTrack, got %v", errBad)
	}

	resp, body := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/api/v1/sv2/prepare", map[string]any{
		"content":    twoVocals,
		"instanceId": "inst1",
		"trackMap":   []int{1, 1},
		"options":    map[string]any{"vocalsOnly": true},
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected HTTP 400 for duplicate SV2 trackMap, got %d: %s", resp.StatusCode, string(body))
	}
	_ = fmt.Sprintf("verified %s", resp.Status)
}

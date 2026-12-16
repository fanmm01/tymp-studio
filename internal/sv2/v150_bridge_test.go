package sv2

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestV150_BridgeHeartbeatFilteringSortingAndEvalLuaRPC(t *testing.T) {
	dir := t.TempDir()
	now := float64(time.Now().Unix())

	// 1) Stale historical heartbeat (2 days old) -> should be hidden
	staleHB := fmt.Sprintf(`{"alive":true,"enabled":true,"allow_eval":true,"instance_id":"sv2-old","timestamp":%.0f,"project_file":"old.svp"}`, now-172800)
	_ = os.WriteFile(filepath.Join(dir, "hb_sv2-old.json"), []byte(staleHB), 0o644)

	// 2) Paused bridge (fresh timestamp, enabled=false) -> must be OFFLINE, not ONLINE
	pausedHB := fmt.Sprintf(`{"alive":true,"enabled":false,"allow_eval":true,"instance_id":"sv2-paused","timestamp":%.0f,"project_file":"paused.svp"}`, now-1)
	_ = os.WriteFile(filepath.Join(dir, "hb_sv2-paused.json"), []byte(pausedHB), 0o644)

	// 3) Live active bridge (fresh, alive=true, enabled=true, allow_eval=true)
	liveHB := fmt.Sprintf(`{"alive":true,"enabled":true,"allow_eval":true,"bridge_version":"2.0.0","host_version":"2.2.1","instance_id":"sv2-live-1","timestamp":%.0f,"project_file":"D:\\demo.svp"}`, now-1)
	_ = os.WriteFile(filepath.Join(dir, "hb_sv2-live-1.json"), []byte(liveHB), 0o644)

	bc := NewBridgeClient(dir, nil)
	insts, hidden, err := bc.ListInstancesDetailed()
	if err != nil {
		t.Fatalf("ListInstancesDetailed failed: %v", err)
	}
	if hidden != 1 {
		t.Fatalf("expected 1 hidden stale heartbeat, got %d", hidden)
	}
	if len(insts) != 2 {
		t.Fatalf("expected 2 visible instances (live + recent paused), got %d: %+v", len(insts), insts)
	}
	if insts[0].InstanceID != "sv2-live-1" || !insts[0].Online || !insts[0].AllowEval || insts[0].HostVersion != "2.2.1" {
		t.Fatalf("expected sv2-live-1 online first, got %+v", insts[0])
	}
	if insts[1].InstanceID != "sv2-paused" || insts[1].Online || insts[1].Enabled {
		t.Fatalf("expected sv2-paused offline second, got %+v", insts[1])
	}

	// 4) Simulate SV2RealtimeBridge.lua responding ONLY to action == "eval_lua" with params.code
	plan := &PushPlan{
		ConfirmToken: "tok_eval_lua_test",
		InstanceID:   "sv2-live-1",
		FileGuardKey: "demo.svp",
		TotalNotes:   1,
		expTime:      time.Now().Add(time.Minute),
		TrackMappings: []TrackMapping{
			{SourceVoiceIndex: 0, SourceName: "Lead", TargetTrackIndex: 1, NoteCount: 1},
		},
		payload: &Payload{
			Meters: []PayloadMeter{{Index: 0, Numerator: 4, Denominator: 4}},
			Tempos: []PayloadTempo{{Position: 0, BPM: 120}},
			Tracks: []PayloadTrack{{
				VoiceIndex: 0,
				Name:       "Lead",
				Notes: []PayloadNote{{
					Onset:    0,
					Duration: 705600000,
					Pitch:    60,
					Lyrics:   "长",
					Phonemes: "ch a N",
					Ruby:     "cháng",
				}},
			}},
		},
	}
	bc.mu.Lock()
	bc.pending[plan.ConfirmToken] = plan
	bc.mu.Unlock()

	reqPath := filepath.Join(dir, "req_sv2-live-1.json")
	resPath := filepath.Join(dir, "res_sv2-live-1.json")
	done := make(chan error, 1)
	go func() {
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			raw, err := os.ReadFile(reqPath)
			if err != nil || len(raw) == 0 {
				time.Sleep(25 * time.Millisecond)
				continue
			}
			var req struct {
				ID     string `json:"id"`
				Action string `json:"action"`
				Params struct {
					Code string `json:"code"`
				} `json:"params"`
				SentAt float64 `json:"sent_at"`
			}
			if err := json.Unmarshal(raw, &req); err != nil {
				done <- err
				return
			}
			if req.Action != "eval_lua" {
				done <- fmt.Errorf("expected action=eval_lua, got %q", req.Action)
				return
			}
			if !strings.Contains(req.Params.Code, `n:setPhonemes("ch a N")`) {
				done <- fmt.Errorf("expected params.code to include n:setPhonemes, got:\n%s", req.Params.Code)
				return
			}
			if req.SentAt <= 0 {
				done <- fmt.Errorf("expected positive sent_at")
				return
			}
			respBytes, _ := json.Marshal(map[string]any{
				"id":          req.ID,
				"instance_id": "sv2-live-1",
				"ok":          true,
				"result":      "OK",
			})
			_ = os.WriteFile(resPath, respBytes, 0o644)
			done <- nil
			return
		}
		done <- fmt.Errorf("timed out waiting for req file")
	}()

	res, err := bc.ConfirmPush(context.Background(), plan.ConfirmToken)
	if err != nil {
		t.Fatalf("ConfirmPush failed: %v", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("simulated SV2 bridge verification failed: %v", err)
	}
	if !res.OK || res.NotesWritten != 1 {
		t.Fatalf("unexpected push result: %+v", res)
	}
	// Polyphone "长" has explicit ruby/phonemes -> must NOT produce false-positive polyphone hint
	if len(res.PolyphoneHints) != 0 {
		t.Fatalf("expected 0 polyphone hints for ruby-annotated note, got %+v", res.PolyphoneHints)
	}
	// res file and lock file must be cleaned up
	if _, err := os.Stat(resPath); !os.IsNotExist(err) {
		t.Fatalf("expected res file to be removed after read")
	}
	if _, err := os.Stat(filepath.Join(dir, "lock_sv2-live-1.lock")); !os.IsNotExist(err) {
		t.Fatalf("expected lock file to be released")
	}
}

func TestV150_DesktopBridgeDirResolution(t *testing.T) {
	t.Setenv("SV2_BRIDGE_DIR", "")
	got := ResolveDesktopBridgeDir("")
	if !strings.HasSuffix(got, ".sv2-bridge") {
		t.Fatalf("expected default desktop dir to end with .sv2-bridge, got %q", got)
	}
	t.Setenv("SV2_BRIDGE_DIR", "/custom/sv2")
	if envGot := ResolveDesktopBridgeDir(""); envGot != "/custom/sv2" {
		t.Fatalf("expected SV2_BRIDGE_DIR override, got %q", envGot)
	}
	if expGot := ResolveDesktopBridgeDir("/explicit/sv2"); expGot != "/explicit/sv2" {
		t.Fatalf("expected explicit override, got %q", expGot)
	}
}

func TestV151_SV2BridgeReviewRegressions(t *testing.T) {
	// P1-18: ScanPolyphones must STILL warn when Ruby is set without Phonemes, and skip only when Phonemes != ""
	t.Run("P1-18 ScanPolyphones ruby without phonemes", func(t *testing.T) {
		pl := &Payload{
			Tracks: []PayloadTrack{{
				VoiceIndex: 0,
				Name:       "Lead",
				Notes: []PayloadNote{
					{Onset: 0, Duration: 705600000, Pitch: 60, Lyrics: "长", Ruby: "cháng", Phonemes: ""},
					{Onset: 705600000, Duration: 705600000, Pitch: 62, Lyrics: "行", Ruby: "p:x i N", Phonemes: "x i N"},
				},
			}},
		}
		hints := ScanPolyphones(pl)
		if len(hints) != 1 || hints[0].Lyric != "长" {
			t.Fatalf("expected 1 polyphone warning for '长' (no phonemes), got %+v", hints)
		}
	})

	// P1-17: ConfirmPush timeout removes req_<id>.json and releases lock
	t.Run("P1-17 timeout removes stale req file", func(t *testing.T) {
		dir := t.TempDir()
		now := float64(time.Now().Unix())
		hb := fmt.Sprintf(`{"alive":true,"enabled":true,"allow_eval":true,"instance_id":"sv2-to","timestamp":%.0f}`, now)
		_ = os.WriteFile(filepath.Join(dir, "hb_sv2-to.json"), []byte(hb), 0o644)

		bc := NewBridgeClient(dir, nil)
		plan := &PushPlan{
			ConfirmToken:  "tok_timeout",
			InstanceID:    "sv2-to",
			TotalNotes:    1,
			expTime:       time.Now().Add(time.Minute),
			TrackMappings: []TrackMapping{{SourceVoiceIndex: 0, SourceName: "Lead", TargetTrackIndex: 1, NoteCount: 1}},
			payload: &Payload{
				Meters: []PayloadMeter{{Index: 0, Numerator: 4, Denominator: 4}},
				Tempos: []PayloadTempo{{Position: 0, BPM: 120}},
				Tracks: []PayloadTrack{{VoiceIndex: 0, Name: "Lead", Notes: []PayloadNote{{Onset: 0, Duration: 705600000, Pitch: 60, Lyrics: "a"}}}},
			},
		}
		bc.mu.Lock()
		bc.pending[plan.ConfirmToken] = plan
		bc.mu.Unlock()

		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		if _, err := bc.ConfirmPush(ctx, plan.ConfirmToken); err == nil {
			t.Fatalf("expected timeout error from ConfirmPush")
		}
		if _, err := os.Stat(filepath.Join(dir, "req_sv2-to.json")); !os.IsNotExist(err) {
			t.Fatalf("expected stale req_sv2-to.json to be removed on timeout")
		}
		if _, err := os.Stat(filepath.Join(dir, "lock_sv2-to.lock")); !os.IsNotExist(err) {
			t.Fatalf("expected lock_sv2-to.lock to be released on timeout")
		}
	})

	// P2-11: Heartbeat in <dir>/runtime/ subdirectory dispatches req/res in the exact same runtime/ directory
	t.Run("P2-11 runtime subdirectory discovery and push", func(t *testing.T) {
		dir := t.TempDir()
		rtDir := filepath.Join(dir, "runtime")
		_ = os.MkdirAll(rtDir, 0o755)
		now := float64(time.Now().Unix())
		hb := fmt.Sprintf(`{"alive":true,"enabled":true,"allow_eval":true,"instance_id":"sv2-rt","timestamp":%.0f}`, now)
		_ = os.WriteFile(filepath.Join(rtDir, "hb_sv2-rt.json"), []byte(hb), 0o644)

		bc := NewBridgeClient(dir, nil)
		insts, err := bc.ListInstances()
		if err != nil || len(insts) != 1 || insts[0].InstanceID != "sv2-rt" || !insts[0].Online {
			t.Fatalf("expected runtime subdir instance discovered online, got %+v err=%v", insts, err)
		}

		plan := &PushPlan{
			ConfirmToken:  "tok_rt",
			InstanceID:    "sv2-rt",
			TotalNotes:    1,
			expTime:       time.Now().Add(time.Minute),
			TrackMappings: []TrackMapping{{SourceVoiceIndex: 0, SourceName: "Lead", TargetTrackIndex: 1, NoteCount: 1}},
			payload: &Payload{
				Meters: []PayloadMeter{{Index: 0, Numerator: 4, Denominator: 4}},
				Tempos: []PayloadTempo{{Position: 0, BPM: 120}},
				Tracks: []PayloadTrack{{VoiceIndex: 0, Name: "Lead", Notes: []PayloadNote{{Onset: 0, Duration: 705600000, Pitch: 60, Lyrics: "a"}}}},
			},
		}
		bc.mu.Lock()
		bc.pending[plan.ConfirmToken] = plan
		bc.mu.Unlock()

		reqPath := filepath.Join(rtDir, "req_sv2-rt.json")
		resPath := filepath.Join(rtDir, "res_sv2-rt.json")
		go func() {
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				raw, err := os.ReadFile(reqPath)
				if err != nil || len(raw) == 0 {
					time.Sleep(20 * time.Millisecond)
					continue
				}
				var req struct{ ID string `json:"id"` }
				if json.Unmarshal(raw, &req) == nil && req.ID != "" {
					respBytes, _ := json.Marshal(map[string]any{"id": req.ID, "instance_id": "sv2-rt", "ok": true})
					_ = os.WriteFile(resPath, respBytes, 0o644)
					return
				}
			}
		}()

		res, err := bc.ConfirmPush(context.Background(), plan.ConfirmToken)
		if err != nil || !res.OK {
			t.Fatalf("runtime subdir ConfirmPush failed: res=%+v err=%v", res, err)
		}
	})
}

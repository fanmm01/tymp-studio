package svs

import (
	"archive/zip"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func createTestZip(t *testing.T, files map[string]string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "test_vb.zip")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	return p
}

func TestV150PresetsAndZipSlipGuard(t *testing.T) {
	presets := PresetVoicebanks()
	if len(presets) < 2 {
		t.Fatalf("expected >=2 curated presets (CHiAKi & Qixuan), got %d", len(presets))
	}
	if presets[0].ID != "chiaki-diffsinger" || presets[1].ID != "qixuan-diffsinger" {
		t.Fatalf("unexpected presets: %+v", presets)
	}

	// Malicious zip-slip archive MUST be rejected
	badZip := createTestZip(t, map[string]string{"../evil.txt": "pwn"})
	if err := ExtractZipSafe(badZip, filepath.Join(t.TempDir(), "vb")); err == nil {
		t.Fatalf("expected zip-slip error, got nil")
	}

	// Valid OpenUtau DiffSinger archive imports cleanly and detects ready=true
	goodZip := createTestZip(t, map[string]string{
		"MySinger/character.txt":      "name=TestSinger\n",
		"MySinger/dsconfig.yaml":      "sample_rate: 44100\nhop_size: 512\n",
		"MySinger/acoustic.onnx":      "fake-acoustic",
		"MySinger/vocoder/model.onnx": "fake-vocoder",
	})
	mgr := NewManager(Options{DataDir: t.TempDir()})
	defer mgr.Close()
	vb, err := mgr.ImportZipFile("MySinger.zip", goodZip)
	if err != nil {
		t.Fatalf("ImportZipFile failed: %v", err)
	}
	if !vb.Installed || !vb.Ready || vb.Name != "TestSinger" {
		t.Fatalf("unexpected imported voicebank: %+v", vb)
	}
	if err := mgr.DeleteVoicebank(vb.ID); err != nil {
		t.Fatalf("DeleteVoicebank failed: %v", err)
	}
}

func TestV150PhraseCacheLRUPrune(t *testing.T) {
	dir := t.TempDir()
	c := NewPhraseCache(dir, 150) // tiny 150-byte cap to force LRU eviction
	k1 := CacheKeyForRequest("chiaki", "v1", "mandarin", []PhraseNote{{Midi: 60, StartSec: 0, DurSec: 0.5, Lyric: "一"}})
	k2 := CacheKeyForRequest("chiaki", "v1", "mandarin", []PhraseNote{{Midi: 62, StartSec: 0, DurSec: 0.5, Lyric: "二"}})

	buf := make([]byte, 100)
	_ = os.WriteFile(c.PathForKey(k1), buf, 0o644)
	old := time.Now().Add(-10 * time.Minute)
	_ = os.Chtimes(c.PathForKey(k1), old, old)
	_ = os.WriteFile(c.PathForKey(k2), buf, 0o644)

	c.Prune()
	if _, ok := c.Get(k1); ok {
		t.Fatalf("expected oldest entry k1 to be evicted by LRU prune")
	}
	if _, ok := c.Get(k2); !ok {
		t.Fatalf("expected newest entry k2 to remain cached")
	}
}

func TestV150WorkerPingProbe(t *testing.T) {
	script, _ := filepath.Abs(filepath.Join("..", "..", "svs_worker", "tymp_svs_worker.py"))
	if _, err := os.Stat(script); err != nil {
		t.Skip("worker script not found")
	}
	mgr := NewManager(Options{
		DataDir:      t.TempDir(),
		WorkerScript: script,
		IdleTimeout:  2 * time.Second,
	})
	defer mgr.Close()
	if !mgr.HasWorker() {
		t.Skip("python not available in test environment")
	}
	st := mgr.Status(context.Background(), true)
	if st.WorkerScript == "" || st.PythonPath == "" {
		t.Fatalf("expected worker & python detected, got %+v", st)
	}
	if len(st.Voicebanks) < 2 {
		t.Fatalf("expected preset voicebanks in status, got %d", len(st.Voicebanks))
	}
}

func TestV151_ReviewRegressions(t *testing.T) {
	// P0-2: ValidateRenderRequest rejects OOM-inducing time spans, bad dur, and out-of-range MIDI
	t.Run("P0-2 ValidateRenderRequest guards", func(t *testing.T) {
		badCases := []RenderRequest{
			{Notes: nil},
			{Notes: []PhraseNote{{Midi: -1, StartSec: 0, DurSec: 0.5, Lyric: "a"}}},
			{Notes: []PhraseNote{{Midi: 128, StartSec: 0, DurSec: 0.5, Lyric: "a"}}},
			{Notes: []PhraseNote{{Midi: 60, StartSec: -1, DurSec: 0.5, Lyric: "a"}}},
			{Notes: []PhraseNote{{Midi: 60, StartSec: 0, DurSec: 99, Lyric: "a"}}},
			{Notes: []PhraseNote{
				{Midi: 60, StartSec: 0, DurSec: 0.5, Lyric: "a"},
				{Midi: 62, StartSec: 999999, DurSec: 0.5, Lyric: "b"},
			}},
		}
		for i, req := range badCases {
			if err := ValidateRenderRequest(req); err == nil {
				t.Fatalf("case %d: expected validation error, got nil", i)
			}
		}
		if err := ValidateRenderRequest(RenderRequest{
			Notes: []PhraseNote{{Midi: 60, StartSec: 0, DurSec: 1.0, Lyric: "你"}},
		}); err != nil {
			t.Fatalf("valid render request rejected: %v", err)
		}
	})

	// P1-12: Curated presets use verified live download URLs
	t.Run("P1-12 preset download URLs", func(t *testing.T) {
		presets := PresetVoicebanks()
		if presets[0].DownloadURL != "https://huggingface.co/chiakic/chiaki-diffsinger/resolve/main/Chiaki.zip" {
			t.Fatalf("unexpected CHiAKi URL: %s", presets[0].DownloadURL)
		}
		if presets[1].DownloadURL != "https://github.com/yqzhishen/qixuan-diffsinger/releases/download/v2.7.0/Qixuan_v2.7.0_DiffSinger_OpenUtau.zip" {
			t.Fatalf("unexpected Qixuan URL: %s", presets[1].DownloadURL)
		}
	})

	// P1-14: InspectDir must not misclassify linguistic.onnx alone as an acoustic model
	t.Run("P1-14 InspectDir ignores linguistic.onnx", func(t *testing.T) {
		dir := t.TempDir()
		_ = os.WriteFile(filepath.Join(dir, "dsconfig.yaml"), []byte("sample_rate: 44100\n"), 0o644)
		_ = os.WriteFile(filepath.Join(dir, "linguistic.onnx"), []byte("fake-ling"), 0o644)
		_ = os.WriteFile(filepath.Join(dir, "vocoder.onnx"), []byte("fake-voc"), 0o644)
		ready, _, _ := InspectDir(dir)
		if ready {
			t.Fatalf("voicebank with only linguistic.onnx must NOT be marked Ready")
		}
	})

	// P2-8: ExtractZipSafe atomic staging preserves existing voicebank on corrupt zip; cache key reflects stamp
	t.Run("P2-8 atomic staging & cache key stamp", func(t *testing.T) {
		dest := filepath.Join(t.TempDir(), "existing_vb")
		_ = os.MkdirAll(dest, 0o755)
		sentinel := filepath.Join(dest, "keep.txt")
		_ = os.WriteFile(sentinel, []byte("precious"), 0o644)

		badZip := createTestZip(t, map[string]string{"../escape.txt": "bad"})
		if err := ExtractZipSafe(badZip, dest); err == nil {
			t.Fatalf("expected zip-slip error")
		}
		got, err := os.ReadFile(sentinel)
		if err != nil || string(got) != "precious" {
			t.Fatalf("existing voicebank was wiped by failed ExtractZipSafe: err=%v got=%q", err, string(got))
		}

		notes := []PhraseNote{{Midi: 60, StartSec: 0, DurSec: 0.5, Lyric: "风"}}
		kA := CacheKeyForRequest("vb1", "stamp-A", "mandarin", notes)
		kB := CacheKeyForRequest("vb1", "stamp-B", "mandarin", notes)
		if kA == kB {
			t.Fatalf("cache key must differ when voicebank stamp changes")
		}
	})
}

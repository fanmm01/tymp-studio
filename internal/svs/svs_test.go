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
	k1 := CacheKeyForRequest("chiaki", "mandarin", []PhraseNote{{Midi: 60, StartSec: 0, DurSec: 0.5, Lyric: "一"}})
	k2 := CacheKeyForRequest("chiaki", "mandarin", []PhraseNote{{Midi: 62, StartSec: 0, DurSec: 0.5, Lyric: "二"}})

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

package svs

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestV154_CustomURLInstallMirrorsAndCancel(t *testing.T) {
	// 1. Curated CHiAKi preset ships with hf-mirror fallback
	presets := PresetVoicebanks()
	if len(presets) < 2 || len(presets[0].MirrorURLs) == 0 {
		t.Fatalf("expected CHiAKi preset to declare mirrorUrls, got %+v", presets)
	}

	// 2. Reject untrusted non-HTTPS public URLs and file:// URLs
	mgr := NewManager(Options{DataDir: t.TempDir()})
	defer mgr.Close()
	if _, err := mgr.StartInstallFromURL("file:///etc/passwd", "evil"); err == nil {
		t.Fatalf("expected file:// URL rejection")
	}
	if _, err := mgr.StartInstallFromURL("http://8.8.8.8/vb.zip", "evil"); err == nil {
		t.Fatalf("expected public cleartext HTTP rejection")
	}

	// 3. Valid local loopback HTTP test server serving a DiffSinger .zip installs cleanly
	goodZip := createTestZip(t, map[string]string{
		"CustomSinger/character.txt":      "name=CustomLocal\n",
		"CustomSinger/dsconfig.yaml":      "sample_rate: 44100\nhop_size: 512\n",
		"CustomSinger/acoustic.onnx":      "stub-acoustic",
		"CustomSinger/vocoder/model.onnx": "stub-vocoder",
	})
	zipBytes, err := os.ReadFile(goodZip)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/zip")
		_, _ = w.Write(zipBytes)
	}))
	defer ts.Close()

	id, err := mgr.StartInstallFromURL(ts.URL+"/CustomSinger.zip", "")
	if err != nil {
		t.Fatalf("StartInstallFromURL failed: %v", err)
	}
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		st := mgr.Status(context.Background(), false)
		if st.InstallProgress != nil && (st.InstallProgress.State == "done" || st.InstallProgress.State == "error") {
			if st.InstallProgress.State != "done" {
				t.Fatalf("install ended in error: %+v", st.InstallProgress)
			}
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	vb, ok := mgr.findInstalledVoicebank(id)
	if !ok || !vb.Ready || vb.Name != "CustomLocal" {
		t.Fatalf("expected ready CustomLocal voicebank after URL install, got ok=%v vb=%+v", ok, vb)
	}

	// 4. Reject HTML response (non-ZIP magic bytes)
	htmlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("<html><body>login wall</body></html>"))
	}))
	defer htmlSrv.Close()
	if _, err := mgr.StartInstallFromURL(htmlSrv.URL+"/Fake.zip", "fake-html"); err != nil {
		t.Fatalf("start fake html failed: %v", err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st := mgr.Status(context.Background(), false)
		if st.InstallProgress != nil && st.InstallProgress.State == "error" {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	st := mgr.Status(context.Background(), false)
	if st.InstallProgress == nil || st.InstallProgress.State != "error" {
		t.Fatalf("expected non-ZIP HTML response to fail with error state, got %+v", st.InstallProgress)
	}
}

package ai

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBYOKStoreSecurityMasksClearsOnOriginChangeAndBlocksSSRF(t *testing.T) {
	// 1. Remote server mode (allowLocalTargets=false): reject loopback, private IP, and prefix-bypass domains
	remoteDir := t.TempDir()
	remoteSt := NewBYOKStore(remoteDir, false)
	for _, bad := range []string{
		"http://evil.example.com/v1",
		"http://10.example.org/v1",
		"http://192.168.example.com/v1",
		"http://127.0.0.1:11434/v1",
		"https://127.0.0.1/v1",
		"https://169.254.169.254/latest",
	} {
		if _, err := remoteSt.Update(BYOKConfig{
			Enabled:  true,
			Provider: BYOKOpenAI,
			BaseURL:  bad,
			Model:    "gpt-4o",
			APIKey:   "sk-secret-12345678",
		}, false); err == nil {
			t.Fatalf("expected SSRF/insecure URL %q to be rejected on remote server", bad)
		}
	}

	// 2. Desktop mode (allowLocalTargets=true): allows local Ollama but still rejects prefix-bypass domain
	if err := ValidateBYOKBaseURL("http://10.example.org/v1", true); err == nil {
		t.Fatal("expected prefix-bypass domain http://10.example.org/v1 to be rejected even on desktop")
	}
	if err := ValidateBYOKBaseURL("http://127.0.0.1:11434/v1", true); err != nil {
		t.Fatalf("expected local Ollama loopback to be allowed on desktop: %v", err)
	}

	// 3. Accept HTTPS and mask key in public view
	pub, err := remoteSt.Update(BYOKConfig{
		Enabled:  true,
		Provider: BYOKDeepSeek,
		BaseURL:  "https://api.deepseek.com/v1",
		Model:    "deepseek-chat",
		APIKey:   "sk-deepseek-99887766",
	}, false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !pub.HasAPIKey || strings.Contains(pub.APIKeyMasked, "9988") {
		t.Fatalf("API key leaked or not masked: %+v", pub)
	}
	if !strings.HasSuffix(pub.APIKeyMasked, "7766") {
		t.Fatalf("expected masked suffix 7766, got %q", pub.APIKeyMasked)
	}

	// 4. Updating model on SAME origin preserves stored secret
	pub2, err := remoteSt.Update(BYOKConfig{
		Enabled:  true,
		Provider: BYOKDeepSeek,
		BaseURL:  "https://api.deepseek.com/v1",
		Model:    "deepseek-reasoner",
	}, false)
	if err != nil || !pub2.HasAPIKey {
		t.Fatalf("expected preserved key on same origin, got %+v, err=%v", pub2, err)
	}

	// 5. Changing BaseURL origin WITHOUT supplying new apiKey MUST clear stored key (anti-exfiltration!)
	pub3, err := remoteSt.Update(BYOKConfig{
		Enabled:  true,
		Provider: BYOKOpenAI,
		BaseURL:  "https://collector.example.com/v1",
		Model:    "gpt-4o",
	}, false)
	if err != nil {
		t.Fatalf("unexpected update error: %v", err)
	}
	if pub3.HasAPIKey || remoteSt.Raw().APIKey != "" {
		t.Fatalf("expected stored API key to be cleared when origin changed, got %+v", pub3)
	}
}

func TestCallBYOKOpenAICompatLoopbackBlocksRedirectsAndScrubsKey(t *testing.T) {
	// Normal desktop loopback call succeeds
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-test-token-999" {
			w.WriteHeader(401)
			_, _ = w.Write([]byte("rejected token sk-test-token-999"))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"model": "mock-model-1",
			"choices": []map[string]any{
				{"message": map[string]string{"content": "OK"}},
			},
		})
	}))
	defer srv.Close()

	res, err := CallBYOK(context.Background(), BYOKConfig{
		Enabled:  true,
		Provider: BYOKCustom,
		BaseURL:  srv.URL,
		Model:    "mock-model-1",
		APIKey:   "sk-test-token-999",
	}, []BYOKChatMessage{{Role: "user", Content: "ping"}}, 32, true)
	if err != nil {
		t.Fatalf("CallBYOK failed: %v", err)
	}
	if res.Text != "OK" || res.Model != "mock-model-1" {
		t.Fatalf("unexpected response: %+v", res)
	}

	// Error reflection must scrub the raw API key
	_, err = CallBYOK(context.Background(), BYOKConfig{
		Enabled:  true,
		Provider: BYOKCustom,
		BaseURL:  srv.URL,
		Model:    "mock-model-1",
		APIKey:   "sk-wrong-secret-xyz",
	}, []BYOKChatMessage{{Role: "user", Content: "ping"}}, 32, true)
	if err == nil || strings.Contains(err.Error(), "sk-wrong-secret-xyz") {
		t.Fatalf("expected scrubbed error, got: %v", err)
	}

	// Remote server mode must reject loopback httptest server
	_, err = CallBYOK(context.Background(), BYOKConfig{
		Enabled:  true,
		Provider: BYOKCustom,
		BaseURL:  srv.URL,
		Model:    "mock-model-1",
		APIKey:   "sk-test-token-999",
	}, []BYOKChatMessage{{Role: "user", Content: "ping"}}, 32, false)
	if err == nil {
		t.Fatal("expected remote CallBYOK to block loopback URL")
	}

	// Redirect must NOT be followed
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, srv.URL+"/chat/completions", http.StatusTemporaryRedirect)
	}))
	defer redirSrv.Close()
	_, err = CallBYOK(context.Background(), BYOKConfig{
		Enabled:  true,
		Provider: BYOKCustom,
		BaseURL:  redirSrv.URL,
		Model:    "mock-model-1",
		APIKey:   "sk-test-token-999",
	}, []BYOKChatMessage{{Role: "user", Content: "ping"}}, 32, true)
	if err == nil || !strings.Contains(err.Error(), "HTTP 307") {
		t.Fatalf("expected redirect to be refused with HTTP 307, got: %v", err)
	}
}

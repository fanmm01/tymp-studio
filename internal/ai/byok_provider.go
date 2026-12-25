package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// BYOKProviderKind identifies the upstream LLM API protocol.
type BYOKProviderKind string

const (
	BYOKOpenAI    BYOKProviderKind = "openai"
	BYOKDeepSeek  BYOKProviderKind = "deepseek"
	BYOKGemini    BYOKProviderKind = "gemini"
	BYOKAnthropic BYOKProviderKind = "anthropic"
	BYOKOllama    BYOKProviderKind = "ollama"
	BYOKCustom    BYOKProviderKind = "custom"
)

// BYOKConfig stores user-provided API credentials locally with strict 0600 permissions.
type BYOKConfig struct {
	Enabled  bool             `json:"enabled"`
	Provider BYOKProviderKind `json:"provider"`
	BaseURL  string           `json:"baseUrl"`
	Model    string           `json:"model"`
	APIKey   string           `json:"apiKey,omitempty"`
}

// BYOKPublicConfig is the safe view returned by HTTP GET endpoints (never leaks raw APIKey).
type BYOKPublicConfig struct {
	Enabled      bool             `json:"enabled"`
	Provider     BYOKProviderKind `json:"provider"`
	BaseURL      string           `json:"baseUrl"`
	Model        string           `json:"model"`
	HasAPIKey    bool             `json:"hasApiKey"`
	APIKeyMasked string           `json:"apiKeyMasked,omitempty"`
}

func MaskSecretKey(k string) string {
	s := strings.TrimSpace(k)
	if s == "" {
		return ""
	}
	if len(s) <= 8 {
		return "••••"
	}
	return s[:3] + "••••" + s[len(s)-4:]
}

func DefaultBYOKBaseURL(p BYOKProviderKind) string {
	switch p {
	case BYOKDeepSeek:
		return "https://api.deepseek.com/v1"
	case BYOKGemini:
		return "https://generativelanguage.googleapis.com/v1beta"
	case BYOKAnthropic:
		return "https://api.anthropic.com/v1"
	case BYOKOllama:
		return "http://127.0.0.1:11434/v1"
	default:
		return "https://api.openai.com/v1"
	}
}

// NormalizeOrigin extracts scheme://host[:port] for origin-binding credential checks.
func NormalizeOrigin(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

func isPrivateOrSpecialIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	return ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified()
}

// ValidateBYOKBaseURL validates scheme & host using strict net.ParseIP CIDR checks (blocks SSRF/prefix bypass).
// When allowLocalTargets is false (remote multi-user servers), only public https:// origins are permitted.
func ValidateBYOKBaseURL(raw string, allowLocalTargets bool) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" || u.User != nil {
		return errors.New("invalid BYOK baseUrl")
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return errors.New("invalid BYOK host")
	}
	ip := net.ParseIP(host)
	isLocalHost := host == "localhost" || (ip != nil && isPrivateOrSpecialIP(ip))

	if scheme == "https" {
		if !allowLocalTargets && isLocalHost {
			return errors.New("private/loopback BYOK targets are forbidden on remote servers")
		}
		return nil
	}
	if scheme == "http" {
		if !allowLocalTargets {
			return errors.New("remote server BYOK baseUrl must use https://")
		}
		if host == "localhost" {
			return nil
		}
		if ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
			return nil
		}
		return errors.New("non-local BYOK baseUrl must use https://")
	}
	return errors.New("unsupported BYOK baseUrl scheme")
}

// BYOKStore persists BYOKConfig atomically in a 0600 JSON file without leaking credentials.
type BYOKStore struct {
	mu                sync.RWMutex
	path              string
	allowLocalTargets bool
	cfg               BYOKConfig
}

func NewBYOKStore(configDir string, allowLocalTargets bool) *BYOKStore {
	s := &BYOKStore{
		path:              filepath.Join(configDir, "byok_ai.json"),
		allowLocalTargets: allowLocalTargets,
		cfg: BYOKConfig{
			Provider: BYOKDeepSeek,
			BaseURL:  DefaultBYOKBaseURL(BYOKDeepSeek),
			Model:    "deepseek-chat",
		},
	}
	if b, err := os.ReadFile(s.path); err == nil && len(b) > 0 {
		var loaded BYOKConfig
		if json.Unmarshal(b, &loaded) == nil {
			s.cfg = loaded
		}
	}
	return s
}

func (s *BYOKStore) Public() BYOKPublicConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return BYOKPublicConfig{
		Enabled:      s.cfg.Enabled,
		Provider:     s.cfg.Provider,
		BaseURL:      s.cfg.BaseURL,
		Model:        s.cfg.Model,
		HasAPIKey:    strings.TrimSpace(s.cfg.APIKey) != "",
		APIKeyMasked: MaskSecretKey(s.cfg.APIKey),
	}
}

func (s *BYOKStore) Raw() BYOKConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cfg
}

// Update saves new BYOK settings atomically under lock.
// Changing the normalized BaseURL origin clears any previously stored APIKey unless a new apiKey is supplied,
// preventing cross-host credential exfiltration.
func (s *BYOKStore) Update(in BYOKConfig, clearAPIKey bool) (BYOKPublicConfig, error) {
	base := strings.TrimRight(strings.TrimSpace(in.BaseURL), "/")
	if base == "" {
		base = DefaultBYOKBaseURL(in.Provider)
	}
	if err := ValidateBYOKBaseURL(base, s.allowLocalTargets); err != nil {
		return BYOKPublicConfig{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	oldOrigin := NormalizeOrigin(s.cfg.BaseURL)
	newOrigin := NormalizeOrigin(base)
	originChanged := oldOrigin != "" && newOrigin != "" && oldOrigin != newOrigin

	next := s.cfg
	next.Enabled = in.Enabled
	if in.Provider != "" {
		next.Provider = in.Provider
	}
	next.BaseURL = base
	if strings.TrimSpace(in.Model) != "" {
		next.Model = strings.TrimSpace(in.Model)
	}
	if clearAPIKey {
		next.APIKey = ""
	} else if strings.TrimSpace(in.APIKey) != "" {
		next.APIKey = strings.TrimSpace(in.APIKey)
	} else if originChanged {
		next.APIKey = ""
	}

	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return BYOKPublicConfig{}, err
	}
	data, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return BYOKPublicConfig{}, err
	}
	tmpPath := fmt.Sprintf("%s.tmp.%d", s.path, time.Now().UnixNano())
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return BYOKPublicConfig{}, err
	}
	if err := os.Rename(tmpPath, s.path); err != nil {
		_ = os.Remove(tmpPath)
		return BYOKPublicConfig{}, err
	}
	s.cfg = next
	return BYOKPublicConfig{
		Enabled:      s.cfg.Enabled,
		Provider:     s.cfg.Provider,
		BaseURL:      s.cfg.BaseURL,
		Model:        s.cfg.Model,
		HasAPIKey:    strings.TrimSpace(s.cfg.APIKey) != "",
		APIKeyMasked: MaskSecretKey(s.cfg.APIKey),
	}, nil
}

// BYOKChatMessage is a protocol-neutral turn message.
type BYOKChatMessage struct {
	Role    string `json:"role"` // system | user | assistant
	Content string `json:"content"`
}

// BYOKResponse holds the assistant reply & model identifier returned by the upstream LLM.
type BYOKResponse struct {
	Text  string `json:"text"`
	Model string `json:"model"`
}

func newHardenedBYOKHTTPClient(allowLocalTargets bool) *http.Client {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if allowLocalTargets {
				return dialer.DialContext(ctx, network, addr)
			}
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("DNS lookup failed for BYOK host")
			}
			for _, ipAddr := range ips {
				if isPrivateOrSpecialIP(ipAddr.IP) {
					return nil, errors.New("SSRF blocked: BYOK target resolved to non-public IP")
				}
			}
			// Dial the verified public IP directly to prevent DNS rebinding
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
	}
	return &http.Client{
		Timeout:   90 * time.Second,
		Transport: tr,
		// Never follow redirects (prevents SSRF redirect & cross-host x-api-key / x-goog-api-key leakage)
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func scrubSecret(s, secret string) string {
	out := strings.TrimSpace(s)
	sec := strings.TrimSpace(secret)
	if sec != "" && len(sec) >= 4 {
		out = strings.ReplaceAll(out, sec, "[REDACTED]")
	}
	if len(out) > 260 {
		out = out[:260] + "..."
	}
	return out
}

// CallBYOK executes one non-streaming chat completion across OpenAI-compatible, Gemini, or Anthropic APIs.
func CallBYOK(ctx context.Context, cfg BYOKConfig, messages []BYOKChatMessage, maxTokens int, allowLocalTargets bool) (*BYOKResponse, error) {
	if err := ValidateBYOKBaseURL(cfg.BaseURL, allowLocalTargets); err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.Model) == "" {
		return nil, errors.New("BYOK model is required")
	}
	if cfg.Provider != BYOKOllama && strings.TrimSpace(cfg.APIKey) == "" {
		return nil, errors.New("BYOK apiKey is required")
	}
	if maxTokens <= 0 {
		maxTokens = 4096
	}
	client := newHardenedBYOKHTTPClient(allowLocalTargets)

	switch cfg.Provider {
	case BYOKGemini:
		return callGeminiBYOK(ctx, client, cfg, messages, maxTokens)
	case BYOKAnthropic:
		return callAnthropicBYOK(ctx, client, cfg, messages, maxTokens)
	default:
		return callOpenAICompatBYOK(ctx, client, cfg, messages, maxTokens)
	}
}

func callOpenAICompatBYOK(ctx context.Context, client *http.Client, cfg BYOKConfig, messages []BYOKChatMessage, maxTokens int) (*BYOKResponse, error) {
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/chat/completions"
	payload := map[string]any{
		"model":       cfg.Model,
		"messages":    messages,
		"max_tokens":  maxTokens,
		"temperature": 0.4,
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if strings.TrimSpace(cfg.APIKey) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(cfg.APIKey))
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New(scrubSecret(err.Error(), cfg.APIKey))
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("BYOK HTTP %d: %s", resp.StatusCode, scrubSecret(string(raw), cfg.APIKey))
	}
	var parsed struct {
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	if len(parsed.Choices) == 0 {
		return nil, errors.New("BYOK returned empty choices")
	}
	m := parsed.Model
	if m == "" {
		m = cfg.Model
	}
	return &BYOKResponse{Text: parsed.Choices[0].Message.Content, Model: m}, nil
}

func callGeminiBYOK(ctx context.Context, client *http.Client, cfg BYOKConfig, messages []BYOKChatMessage, maxTokens int) (*BYOKResponse, error) {
	endpoint := fmt.Sprintf("%s/models/%s:generateContent", strings.TrimRight(cfg.BaseURL, "/"), url.PathEscape(cfg.Model))
	var sysText string
	var contents []map[string]any
	for _, m := range messages {
		if m.Role == "system" {
			sysText += m.Content + "\n"
			continue
		}
		role := "user"
		if m.Role == "assistant" {
			role = "model"
		}
		contents = append(contents, map[string]any{
			"role":  role,
			"parts": []map[string]string{{"text": m.Content}},
		})
	}
	payload := map[string]any{
		"contents": contents,
		"generationConfig": map[string]any{
			"maxOutputTokens": maxTokens,
			"temperature":     0.4,
		},
	}
	if strings.TrimSpace(sysText) != "" {
		payload["systemInstruction"] = map[string]any{
			"parts": []map[string]string{{"text": strings.TrimSpace(sysText)}},
		}
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-goog-api-key", strings.TrimSpace(cfg.APIKey))
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New(scrubSecret(err.Error(), cfg.APIKey))
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("Gemini BYOK HTTP %d: %s", resp.StatusCode, scrubSecret(string(raw), cfg.APIKey))
	}
	var parsed struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	if len(parsed.Candidates) == 0 || len(parsed.Candidates[0].Content.Parts) == 0 {
		return nil, errors.New("Gemini BYOK returned empty response")
	}
	var sb strings.Builder
	for _, p := range parsed.Candidates[0].Content.Parts {
		sb.WriteString(p.Text)
	}
	return &BYOKResponse{Text: sb.String(), Model: cfg.Model}, nil
}

func callAnthropicBYOK(ctx context.Context, client *http.Client, cfg BYOKConfig, messages []BYOKChatMessage, maxTokens int) (*BYOKResponse, error) {
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/messages"
	var sysText string
	var msgs []map[string]string
	for _, m := range messages {
		if m.Role == "system" {
			sysText += m.Content + "\n"
			continue
		}
		msgs = append(msgs, map[string]string{"role": m.Role, "content": m.Content})
	}
	payload := map[string]any{
		"model":      cfg.Model,
		"max_tokens": maxTokens,
		"messages":   msgs,
	}
	if strings.TrimSpace(sysText) != "" {
		payload["system"] = strings.TrimSpace(sysText)
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-api-key", strings.TrimSpace(cfg.APIKey))
	req.Header.Set("anthropic-version", "2023-06-01")
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New(scrubSecret(err.Error(), cfg.APIKey))
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("Anthropic BYOK HTTP %d: %s", resp.StatusCode, scrubSecret(string(raw), cfg.APIKey))
	}
	var parsed struct {
		Model   string `json:"model"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	var sb strings.Builder
	for _, blk := range parsed.Content {
		if blk.Type == "text" {
			sb.WriteString(blk.Text)
		}
	}
	if sb.Len() == 0 {
		return nil, errors.New("Anthropic BYOK returned empty content")
	}
	m := parsed.Model
	if m == "" {
		m = cfg.Model
	}
	return &BYOKResponse{Text: sb.String(), Model: m}, nil
}

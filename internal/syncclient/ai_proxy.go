package syncclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
	"tymp-studio/internal/ai"

	"github.com/gorilla/websocket"
)

// CloudAIStatus aggregates the desktop user's connected cloud server AI readiness without leaking tokens.
type CloudAIStatus struct {
	Connected          bool      `json:"connected"`
	ServerURL          string    `json:"serverUrl,omitempty"`
	Username           string    `json:"username,omitempty"`
	Role               string    `json:"role,omitempty"`
	AIAccess           bool      `json:"aiAccess"`
	AIInviteConfigured bool      `json:"aiInviteConfigured"`
	AllowAIFullAccess  bool      `json:"allowAiFullAccess"`
	Elevated           bool      `json:"elevated"`
	ElevatedUntil      string    `json:"elevatedUntil,omitempty"`
	Status             ai.Status `json:"status"`
	Error              string    `json:"error,omitempty"`
}

// CloudAIModelsResult mirrors GET /api/v1/ai/models from the remote tymp-server.
type CloudAIModelsResult struct {
	Models        []ai.ModelInfo `json:"models"`
	DefaultModel  string         `json:"defaultModel"`
	LastUsedModel string         `json:"lastUsedModel"`
	Error         string         `json:"error,omitempty"`
}

// APIErrorDetails extracts remote HTTP status code and structured error code from a proxy failure.
func APIErrorDetails(err error) (status int, code string, ok bool) {
	var apiErr *httpAPIError
	if errors.As(err, &apiErr) {
		return apiErr.Status, apiErr.Code, true
	}
	return 0, "", false
}

// SetAIEventCallback registers a callback fired whenever the desktop Cloud AI WebSocket bridge
// receives a remote `ai` event from the connected tymp-server.
func (m *Manager) SetAIEventCallback(fn func(ai.StreamEvent)) {
	m.mu.Lock()
	m.onAIEvent = fn
	m.mu.Unlock()
}

// Close releases background connections held by the desktop cloud sync manager.
func (m *Manager) Close() {
	m.StopAIStream()
}

func (m *Manager) activeCloudCreds() (baseURL, token string, cfg Config, err error) {
	m.mu.RLock()
	c := m.cfg
	m.mu.RUnlock()
	if strings.TrimSpace(c.Token) == "" {
		return "", "", c, ErrNotConnected
	}
	if isExpiredTime(c.ExpiresAt) {
		m.handleSessionExpired(c.ServerURL, c.Token, ErrSessionExpired.Error())
		return "", "", c, ErrSessionExpired
	}
	return c.ServerURL, c.Token, c, nil
}

// AIStatus queries the connected remote tymp-server's AI availability and access gates.
// Makes zero network calls when the desktop client is not logged in to a cloud server.
func (m *Manager) AIStatus(ctx context.Context, refresh bool) CloudAIStatus {
	baseURL, tok, cfg, err := m.activeCloudCreds()
	if err != nil {
		out := CloudAIStatus{
			Connected:          false,
			ServerURL:          cfg.ServerURL,
			AIInviteConfigured: cfg.AIInviteConfigured,
		}
		if errors.Is(err, ErrSessionExpired) {
			out.Error = err.Error()
		}
		return out
	}

	out := CloudAIStatus{
		Connected:          true,
		ServerURL:          baseURL,
		Username:           cfg.Username,
		Role:               cfg.Role,
		AIAccess:           cfg.AIAccess,
		AIInviteConfigured: cfg.AIInviteConfigured,
	}

	pctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	path := "/api/v1/ai/status"
	if refresh {
		path += "?refresh=1"
	}
	var resp struct {
		Status             ai.Status `json:"status"`
		AIAccess           bool      `json:"aiAccess"`
		AIInviteConfigured bool      `json:"aiInviteConfigured"`
		Elevated           bool      `json:"elevated"`
		ElevatedUntil      string    `json:"elevatedUntil"`
	}
	if err := m.doJSON(pctx, baseURL, tok, http.MethodGet, path, nil, nil, &resp); err != nil {
		if errors.Is(err, ErrSessionExpired) {
			out.Connected = false
			out.AIAccess = false
		}
		out.Error = err.Error()
		return out
	}
	out.Status = resp.Status
	out.AIAccess = resp.AIAccess
	out.AIInviteConfigured = resp.AIInviteConfigured
	out.AllowAIFullAccess = resp.Status.AllowAIFullAccess
	out.Elevated = resp.Elevated
	out.ElevatedUntil = resp.ElevatedUntil

	// Keep cached desktop cloud AI access flags in sync with authoritative remote status.
	changed := false
	m.mu.Lock()
	if strings.EqualFold(m.cfg.ServerURL, baseURL) && m.cfg.Token == tok {
		if m.cfg.AIAccess != resp.AIAccess {
			m.cfg.AIAccess = resp.AIAccess
			changed = true
		}
		if m.cfg.AIInviteConfigured != resp.AIInviteConfigured {
			m.cfg.AIInviteConfigured = resp.AIInviteConfigured
			changed = true
		}
		if changed {
			_ = m.saveConfigLocked()
		}
	}
	m.mu.Unlock()
	if changed {
		m.emitStatus()
	}
	return out
}

// AIModels proxies GET /api/v1/ai/models from the connected remote tymp-server.
func (m *Manager) AIModels(ctx context.Context, refresh bool) (*CloudAIModelsResult, error) {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return nil, err
	}
	path := "/api/v1/ai/models"
	if refresh {
		path += "?refresh=1"
	}
	var out CloudAIModelsResult
	if err := m.doJSON(ctx, baseURL, tok, http.MethodGet, path, nil, nil, &out); err != nil {
		return nil, err
	}
	if out.Models == nil {
		out.Models = []ai.ModelInfo{}
	}
	return &out, nil
}

// AIChat ensures the remote AI WebSocket bridge is connected and then proxies POST /api/v1/ai/chat.
func (m *Manager) AIChat(ctx context.Context, req ai.ChatRequest) (string, error) {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return "", err
	}
	if err := m.EnsureAIStream(ctx); err != nil {
		return "", fmt.Errorf("连接云端 AI 事件流失败: %w", err)
	}
	// Remote server cannot reach user's local desktop SV2 instance.
	req.Sv2AutoPush = false
	// Never forward an explicit effort tier when the target model already embeds a fixed tier suffix.
	if ai.ModelHasEffortSuffix(req.Model) {
		req.Effort = ""
	}
	var resp struct {
		TurnID string `json:"turnId"`
	}
	if err := m.doJSON(ctx, baseURL, tok, http.MethodPost, "/api/v1/ai/chat", nil, req, &resp); err != nil {
		return "", err
	}
	return resp.TurnID, nil
}

// AIKill proxies POST /api/v1/ai/kill to the connected remote tymp-server.
func (m *Manager) AIKill(ctx context.Context, turnID string) (bool, error) {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return false, err
	}
	var resp struct {
		Killed bool `json:"killed"`
	}
	if err := m.doJSON(ctx, baseURL, tok, http.MethodPost, "/api/v1/ai/kill", nil, map[string]string{"turnId": turnID}, &resp); err != nil {
		return false, err
	}
	return resp.Killed, nil
}

// AIElevate proxies POST /api/v1/ai/elevate to the connected remote tymp-server (admin only).
func (m *Manager) AIElevate(ctx context.Context, secret string, ttlMinutes int) (string, error) {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return "", err
	}
	var resp struct {
		OK            bool   `json:"ok"`
		ElevatedUntil string `json:"elevatedUntil"`
	}
	if err := m.doJSON(ctx, baseURL, tok, http.MethodPost, "/api/v1/ai/elevate", nil, map[string]any{
		"secret":     secret,
		"ttlMinutes": ttlMinutes,
	}, &resp); err != nil {
		return "", err
	}
	return resp.ElevatedUntil, nil
}

// AIAcceptProposal proxies POST /api/v1/ai/proposals/{id}/accept to the connected remote tymp-server.
func (m *Manager) AIAcceptProposal(ctx context.Context, propID string) (*ai.PatchProposal, error) {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return nil, err
	}
	var out ai.PatchProposal
	path := "/api/v1/ai/proposals/" + url.PathEscape(propID) + "/accept"
	if err := m.doJSON(ctx, baseURL, tok, http.MethodPost, path, nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// AIRejectProposal proxies POST /api/v1/ai/proposals/{id}/reject to the connected remote tymp-server.
func (m *Manager) AIRejectProposal(ctx context.Context, propID string) (*ai.PatchProposal, error) {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return nil, err
	}
	var out ai.PatchProposal
	path := "/api/v1/ai/proposals/" + url.PathEscape(propID) + "/reject"
	if err := m.doJSON(ctx, baseURL, tok, http.MethodPost, path, nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// AIRollbackTurn proxies POST /api/v1/ai/turns/{id}/rollback to the connected remote tymp-server.
func (m *Manager) AIRollbackTurn(ctx context.Context, turnID string) (*ai.TurnRecord, error) {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return nil, err
	}
	var out ai.TurnRecord
	path := "/api/v1/ai/turns/" + url.PathEscape(turnID) + "/rollback"
	if err := m.doJSON(ctx, baseURL, tok, http.MethodPost, path, nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// AIArtifact proxies GET /api/v1/ai/artifacts/{id} to the connected remote tymp-server.
func (m *Manager) AIArtifact(ctx context.Context, artifactID string) (*ai.ArtifactContent, error) {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return nil, err
	}
	var out ai.ArtifactContent
	path := "/api/v1/ai/artifacts/" + url.PathEscape(strings.TrimSpace(artifactID))
	if err := m.doJSON(ctx, baseURL, tok, http.MethodGet, path, nil, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (m *Manager) dialRemoteAIWS(ctx context.Context, baseURL, tok string) (*websocket.Conn, error) {
	dctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	var tResp struct {
		Ticket string `json:"ticket"`
	}
	if err := m.doJSON(dctx, baseURL, tok, http.MethodPost, "/api/v1/auth/ws-ticket", nil, nil, &tResp); err != nil {
		return nil, err
	}
	u, err := url.Parse(baseURL)
	if err != nil {
		return nil, err
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		u.Scheme = "wss"
	default:
		u.Scheme = "ws"
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/api/v1/ws"
	q := u.Query()
	if strings.TrimSpace(tResp.Ticket) != "" {
		q.Set("ticket", tResp.Ticket)
	}
	u.RawQuery = q.Encode()

	conn, resp, err := websocket.DefaultDialer.DialContext(dctx, u.String(), nil)
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			m.handleSessionExpired(baseURL, tok, ErrSessionExpired.Error())
			return nil, ErrSessionExpired
		}
		return nil, err
	}
	return conn, nil
}

// EnsureAIStream establishes (or reuses) a live WebSocket event bridge to the connected remote
// tymp-server so streaming cloud AI events arrive with zero missed frames.
func (m *Manager) EnsureAIStream(ctx context.Context) error {
	baseURL, tok, _, err := m.activeCloudCreds()
	if err != nil {
		return err
	}

	m.aiStreamMu.Lock()
	if m.aiStreamStop != nil && m.aiStreamConn != nil && strings.EqualFold(m.aiStreamURL, baseURL) && m.aiStreamTok == tok {
		m.aiStreamMu.Unlock()
		return nil
	}
	// Tear down any stale stream before dialing a fresh connection.
	prevStop := m.aiStreamStop
	prevConn := m.aiStreamConn
	m.aiStreamStop = nil
	m.aiStreamConn = nil
	m.aiStreamGen++
	gen := m.aiStreamGen
	m.aiStreamMu.Unlock()

	if prevStop != nil {
		prevStop()
	}
	if prevConn != nil {
		_ = prevConn.Close()
	}

	conn, err := m.dialRemoteAIWS(ctx, baseURL, tok)
	if err != nil {
		return err
	}

	sctx, cancel := context.WithCancel(context.Background())
	m.aiStreamMu.Lock()
	if m.aiStreamGen != gen {
		// Another caller started/stopped the stream concurrently while we were dialing.
		m.aiStreamMu.Unlock()
		cancel()
		_ = conn.Close()
		return nil
	}
	m.aiStreamStop = cancel
	m.aiStreamConn = conn
	m.aiStreamURL = baseURL
	m.aiStreamTok = tok
	m.aiStreamMu.Unlock()

	go m.runAIStreamLoop(sctx, gen, baseURL, tok, conn)
	return nil
}

// StopAIStream immediately shuts down any active remote Cloud AI WebSocket bridge.
func (m *Manager) StopAIStream() {
	m.aiStreamMu.Lock()
	stop := m.aiStreamStop
	conn := m.aiStreamConn
	m.aiStreamStop = nil
	m.aiStreamConn = nil
	m.aiStreamURL = ""
	m.aiStreamTok = ""
	m.aiStreamGen++
	m.aiStreamMu.Unlock()

	if stop != nil {
		stop()
	}
	if conn != nil {
		_ = conn.Close()
	}
}

func (m *Manager) runAIStreamLoop(ctx context.Context, gen uint64, baseURL, tok string, firstConn *websocket.Conn) {
	conn := firstConn
	backoff := 800 * time.Millisecond

	defer func() {
		if conn != nil {
			_ = conn.Close()
		}
		m.aiStreamMu.Lock()
		if m.aiStreamGen == gen {
			m.aiStreamConn = nil
			m.aiStreamStop = nil
		}
		m.aiStreamMu.Unlock()
	}()

	for {
		if conn == nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			// Verify credentials still match before attempting reconnect.
			curURL, curTok, _, err := m.activeCloudCreds()
			if err != nil || !strings.EqualFold(curURL, baseURL) || curTok != tok {
				return
			}
			c, err := m.dialRemoteAIWS(ctx, baseURL, tok)
			if err != nil {
				if errors.Is(err, ErrSessionExpired) || errors.Is(err, ErrNotConnected) {
					return
				}
				backoff = backoff * 2
				if backoff > 10*time.Second {
					backoff = 10 * time.Second
				}
				continue
			}
			conn = c
			backoff = 800 * time.Millisecond
			m.aiStreamMu.Lock()
			if m.aiStreamGen != gen || ctx.Err() != nil {
				m.aiStreamMu.Unlock()
				_ = conn.Close()
				return
			}
			m.aiStreamConn = conn
			m.aiStreamMu.Unlock()
		}

		for {
			_, raw, err := conn.ReadMessage()
			if err != nil {
				_ = conn.Close()
				conn = nil
				m.aiStreamMu.Lock()
				if m.aiStreamGen == gen {
					m.aiStreamConn = nil
				}
				m.aiStreamMu.Unlock()
				if ctx.Err() != nil {
					return
				}
				break
			}
			var env struct {
				Topic string          `json:"topic"`
				Data  json.RawMessage `json:"data"`
			}
			if json.Unmarshal(raw, &env) != nil || env.Topic != "ai" {
				continue
			}
			var ev ai.StreamEvent
			if json.Unmarshal(env.Data, &ev) != nil {
				continue
			}
			ev.Source = "cloud"
			m.mu.RLock()
			cb := m.onAIEvent
			m.mu.RUnlock()
			if cb != nil {
				cb(ev)
			}
		}
	}
}

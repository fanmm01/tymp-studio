package ai

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/workspace"
)

type PermissionMode string

const (
	PermPlan             PermissionMode = "plan"
	PermPatchReview      PermissionMode = "patch-review"
	PermWorkspaceAuto    PermissionMode = "workspace-auto"
	PermHostUnrestricted PermissionMode = "host-unrestricted"
)

var (
	ErrFullAccessDisabled    = errors.New("server has not enabled --allow-ai-full-access")
	ErrElevationRequired     = errors.New("host-unrestricted mode requires secondary password/token elevation")
	ErrInvalidPermissionMode = errors.New("invalid AI permission mode")
	ErrAgyNotFound           = errors.New("Antigravity CLI (agy) not found on server host")
	ErrTurnNotFound          = errors.New("AI turn or proposal not found")
)

type Config struct {
	AgyPath           string
	AllowAIFullAccess bool
	SelfExePath       string
	StagingBaseURL    string // e.g. http://127.0.0.1:8080
	InternalToken     string // secret shared strictly with local --mcp child process
}

type ChatRequest struct {
	SessionID              string         `json:"sessionId,omitempty"`
	FilePath               string         `json:"filePath"`
	CurrentText            string         `json:"currentText,omitempty"`
	Prompt                 string         `json:"prompt"`
	ConversationID         string         `json:"conversationId,omitempty"`
	Model                  string         `json:"model,omitempty"`      // flash_lite | flash | pro
	Effort                 string         `json:"effort,omitempty"`     // low | medium | high | max
	Permission             PermissionMode `json:"permission,omitempty"` // plan | patch-review | workspace-auto | host-unrestricted
	Sv2AutoPush            bool           `json:"sv2AutoPush,omitempty"`
	ExtraDirs              []string       `json:"extraDirs,omitempty"`
	SelectionNote          string         `json:"selectionNote,omitempty"`
	HasValidElevationToken bool           `json:"-"`
}

type StreamEvent struct {
	Type           string          `json:"type"` // started | thought | delta | tool_call | tool_result | proposal | turn_applied | done | error
	TurnID         string          `json:"turnId"`
	ConversationID string          `json:"conversationId,omitempty"`
	Text           string          `json:"text,omitempty"`
	ToolName       string          `json:"toolName,omitempty"`
	ToolArgs       any             `json:"toolArgs,omitempty"`
	Proposal       *PatchProposal  `json:"proposal,omitempty"`
	Turn           *TurnRecord     `json:"turn,omitempty"`
	Error          string          `json:"error,omitempty"`
	Timestamp      string          `json:"timestamp"`
}

type PatchProposal struct {
	ID           string          `json:"id"`
	TurnID       string          `json:"turnId"`
	FilePath     string          `json:"filePath"`
	Explanation  string          `json:"explanation"`
	OriginalText string          `json:"originalText"`
	ProposedText string          `json:"proposedText"`
	OriginalAST  json.RawMessage `json:"originalAst,omitempty"`
	PreviewAST   json.RawMessage `json:"previewAst,omitempty"`
	Status       string          `json:"status"` // pending | accepted | rejected
	CreatedAt    string          `json:"createdAt"`
}

type TurnRecord struct {
	TurnID         string          `json:"turnId"`
	ConversationID string          `json:"conversationId,omitempty"`
	FilePath       string          `json:"filePath"`
	Permission     PermissionMode  `json:"permission"`
	Prompt         string          `json:"prompt"`
	StartedAt      string          `json:"startedAt"`
	FinishedAt     string          `json:"finishedAt,omitempty"`
	BeforeText     string          `json:"beforeText,omitempty"`
	AfterText      string          `json:"afterText,omitempty"`
	BeforeAST      json.RawMessage `json:"beforeAst,omitempty"`
	AfterAST       json.RawMessage `json:"afterAst,omitempty"`
	Changed        bool            `json:"changed"`
	RolledBack     bool            `json:"rolledBack"`
	ToolCalls      []string        `json:"toolCalls,omitempty"`
	SnapshotFiles  map[string]bool `json:"-"`
}

type AuditRecord struct {
	Timestamp      string         `json:"timestamp"`
	TurnID         string         `json:"turnId"`
	SessionID      string         `json:"sessionId"`
	ConversationID string         `json:"conversationId,omitempty"`
	Permission     PermissionMode `json:"permission"`
	FilePath       string         `json:"filePath"`
	Prompt         string         `json:"prompt"`
	ToolCalls      []string       `json:"toolCalls,omitempty"`
	Changed        bool           `json:"changed"`
	AfterSHA256    string         `json:"afterSha256,omitempty"`
	Action         string         `json:"action"` // run | accept_proposal | reject_proposal | rollback | kill
	Error          string         `json:"error,omitempty"`
}

type Status struct {
	HasAgy            bool   `json:"hasAgy"`
	AgyPath           string `json:"agyPath"`
	AllowAIFullAccess bool   `json:"allowAiFullAccess"`
	ActiveTurnID      string `json:"activeTurnId,omitempty"`
}

type EmitFunc func(ev StreamEvent)

type Orchestrator struct {
	cfg   Config
	store *workspace.Store
	eng   *engine.Engine
	emit  EmitFunc

	mu        sync.RWMutex
	active    map[string]*activeRun
	proposals map[string]*PatchProposal
	turns     map[string]*TurnRecord
}

type activeRun struct {
	cancel context.CancelFunc
	cmd    *exec.Cmd
}

func FindAgy(hint string) string {
	candidates := []string{
		hint,
		filepath.Join(os.Getenv("LOCALAPPDATA"), "agy", "bin", "agy.exe"),
		filepath.Join(os.Getenv("HOME"), ".local", "bin", "agy"),
	}
	for _, c := range candidates {
		if c != "" {
			if _, err := os.Stat(c); err == nil {
				return c
			}
		}
	}
	if p, err := exec.LookPath("agy"); err == nil {
		return p
	}
	return ""
}

func NewOrchestrator(cfg Config, store *workspace.Store, eng *engine.Engine, emit EmitFunc) *Orchestrator {
	cfg.AgyPath = FindAgy(cfg.AgyPath)
	if cfg.SelfExePath == "" {
		if p, err := os.Executable(); err == nil {
			cfg.SelfExePath = p
		}
	}
	if cfg.InternalToken == "" {
		var b [16]byte
		_, _ = rand.Read(b[:])
		cfg.InternalToken = hex.EncodeToString(b[:])
	}
	return &Orchestrator{
		cfg:       cfg,
		store:     store,
		eng:       eng,
		emit:      emit,
		active:    make(map[string]*activeRun),
		proposals: make(map[string]*PatchProposal),
		turns:     make(map[string]*TurnRecord),
	}
}

func (o *Orchestrator) InternalToken() string { return o.cfg.InternalToken }
func (o *Orchestrator) SetStagingBaseURL(u string) {
	o.mu.Lock()
	o.cfg.StagingBaseURL = u
	o.mu.Unlock()
}

func (o *Orchestrator) Status() Status {
	o.mu.RLock()
	defer o.mu.RUnlock()
	activeID := ""
	for k := range o.active {
		activeID = k
		break
	}
	return Status{
		HasAgy:            o.cfg.AgyPath != "",
		AgyPath:           o.cfg.AgyPath,
		AllowAIFullAccess: o.cfg.AllowAIFullAccess,
		ActiveTurnID:      activeID,
	}
}

// BuildAgyArgs constructs strictly validated agy CLI arguments for each of the 4 permission tiers.
func BuildAgyArgs(req ChatRequest, cfg Config, mcpSettingsJSON string) ([]string, error) {
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = "flash"
	}
	effort := strings.TrimSpace(req.Effort)
	if effort != "low" && effort != "medium" && effort != "high" && effort != "max" && effort != "xhigh" {
		effort = "medium"
	}
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--model", model,
		"--effort", effort,
	}
	if mcpSettingsJSON != "" {
		args = append(args, "--settings", mcpSettingsJSON)
	}
	perm := req.Permission
	if perm == "" {
		perm = PermPatchReview
	}
	switch perm {
	case PermPlan:
		args = append(args, "--mode", "plan", "--sandbox")
	case PermPatchReview:
		args = append(args, "--mode", "accept-edits", "--sandbox")
	case PermWorkspaceAuto:
		args = append(args, "--mode", "auto", "--sandbox")
	case PermHostUnrestricted:
		if !cfg.AllowAIFullAccess {
			return nil, ErrFullAccessDisabled
		}
		if !req.HasValidElevationToken {
			return nil, ErrElevationRequired
		}
		args = append(args, "--mode", "auto", "--dangerously-skip-permissions")
		for _, dir := range req.ExtraDirs {
			if strings.TrimSpace(dir) != "" {
				args = append(args, "--add-dir", strings.TrimSpace(dir))
			}
		}
	default:
		return nil, ErrInvalidPermissionMode
	}
	if strings.TrimSpace(req.ConversationID) != "" {
		args = append(args, "--conversation", strings.TrimSpace(req.ConversationID))
	}
	return args, nil
}

func newID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(b[:]))
}

func (o *Orchestrator) buildMcpSettings(turnID string, perm PermissionMode, sv2Auto bool) string {
	o.mu.RLock()
	baseURL := o.cfg.StagingBaseURL
	selfExe := o.cfg.SelfExePath
	tok := o.cfg.InternalToken
	o.mu.RUnlock()
	if selfExe == "" {
		return ""
	}
	mcpArgs := []string{"--mcp", "--workspace", o.store.Root(), "--permission", string(perm), "--turn-id", turnID}
	if baseURL != "" {
		mcpArgs = append(mcpArgs, "--staging-url", baseURL)
	}
	if sv2Auto {
		mcpArgs = append(mcpArgs, "--sv2-auto-push")
	}
	env := map[string]string{
		"TYMP_MCP_TOKEN": tok,
	}
	obj := map[string]any{
		"mcpServers": map[string]any{
			"tymp": map[string]any{
				"command": selfExe,
				"args":    mcpArgs,
				"env":     env,
			},
		},
	}
	b, _ := json.Marshal(obj)
	return string(b)
}

func (o *Orchestrator) RegisterProposal(prop *PatchProposal) (*PatchProposal, error) {
	if prop.ID == "" {
		prop.ID = newID("prop")
	}
	prop.Status = "pending"
	prop.CreatedAt = time.Now().Format(time.RFC3339)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if prop.OriginalText != "" && len(prop.OriginalAST) == 0 {
		if a, err := o.eng.ParseAST(ctx, prop.OriginalText, false); err == nil {
			prop.OriginalAST = a
		}
	}
	if prop.ProposedText != "" && len(prop.PreviewAST) == 0 {
		a, err := o.eng.ParseAST(ctx, prop.ProposedText, false)
		if err != nil {
			return nil, fmt.Errorf("C core validation failed on proposed patch: %w", err)
		}
		prop.PreviewAST = a
	}

	o.mu.Lock()
	o.proposals[prop.ID] = prop
	o.mu.Unlock()
	if o.emit != nil {
		o.emit(StreamEvent{
			Type:      "proposal",
			TurnID:    prop.TurnID,
			Proposal:  prop,
			Timestamp: time.Now().Format(time.RFC3339),
		})
	}
	return prop, nil
}

func (o *Orchestrator) AcceptProposal(propID, sessionID string) (*PatchProposal, error) {
	o.mu.Lock()
	prop, ok := o.proposals[propID]
	if !ok {
		o.mu.Unlock()
		return nil, ErrTurnNotFound
	}
	prop.Status = "accepted"
	o.mu.Unlock()

	sha, err := o.store.AtomicWrite(prop.FilePath, prop.ProposedText, true, "ai-accept")
	if err != nil {
		return nil, err
	}
	_ = o.store.AppendAudit(AuditRecord{
		Timestamp:   time.Now().Format(time.RFC3339),
		TurnID:      prop.TurnID,
		SessionID:   sessionID,
		Permission:  PermPatchReview,
		FilePath:    prop.FilePath,
		Changed:     true,
		AfterSHA256: sha,
		Action:      "accept_proposal",
	})
	return prop, nil
}

func (o *Orchestrator) RejectProposal(propID, sessionID string) (*PatchProposal, error) {
	o.mu.Lock()
	prop, ok := o.proposals[propID]
	if !ok {
		o.mu.Unlock()
		return nil, ErrTurnNotFound
	}
	prop.Status = "rejected"
	o.mu.Unlock()
	_ = o.store.AppendAudit(AuditRecord{
		Timestamp:  time.Now().Format(time.RFC3339),
		TurnID:     prop.TurnID,
		SessionID:  sessionID,
		Permission: PermPatchReview,
		FilePath:   prop.FilePath,
		Action:     "reject_proposal",
	})
	return prop, nil
}

func (o *Orchestrator) RollbackTurn(turnID, sessionID string) (*TurnRecord, error) {
	o.mu.Lock()
	tr, ok := o.turns[turnID]
	if !ok {
		o.mu.Unlock()
		return nil, ErrTurnNotFound
	}
	o.mu.Unlock()

	if len(tr.SnapshotFiles) > 0 {
		if err := o.store.RollbackTurnSnapshot(turnID, tr.SnapshotFiles); err != nil {
			return nil, err
		}
	} else if tr.FilePath != "" && tr.BeforeText != "" {
		if _, err := o.store.AtomicWrite(tr.FilePath, tr.BeforeText, true, "ai-rollback"); err != nil {
			return nil, err
		}
	}
	o.mu.Lock()
	tr.RolledBack = true
	o.mu.Unlock()
	_ = o.store.AppendAudit(AuditRecord{
		Timestamp:  time.Now().Format(time.RFC3339),
		TurnID:     turnID,
		SessionID:  sessionID,
		Permission: tr.Permission,
		FilePath:   tr.FilePath,
		Changed:    true,
		Action:     "rollback",
	})
	return tr, nil
}

func (o *Orchestrator) KillTurn(turnID, sessionID string) bool {
	o.mu.Lock()
	ar, ok := o.active[turnID]
	if ok {
		delete(o.active, turnID)
	}
	o.mu.Unlock()
	if !ok {
		return false
	}
	ar.cancel()
	killProcessTree(ar.cmd)
	_ = o.store.AppendAudit(AuditRecord{
		Timestamp: time.Now().Format(time.RFC3339),
		TurnID:    turnID,
		SessionID: sessionID,
		Action:    "kill",
	})
	return true
}

func (o *Orchestrator) ListTurns() []*TurnRecord {
	o.mu.RLock()
	defer o.mu.RUnlock()
	out := make([]*TurnRecord, 0, len(o.turns))
	for _, t := range o.turns {
		out = append(out, t)
	}
	return out
}

// StartChat starts an async streaming agy CLI turn and immediately returns the turnID.
func (o *Orchestrator) StartChat(req ChatRequest) (string, error) {
	if o.cfg.AgyPath == "" {
		return "", ErrAgyNotFound
	}
	perm := req.Permission
	if perm == "" {
		perm = PermPatchReview
	}
	req.Permission = perm
	turnID := newID("turn")
	mcpCfg := o.buildMcpSettings(turnID, perm, req.Sv2AutoPush)
	args, err := BuildAgyArgs(req, o.cfg, mcpCfg)
	if err != nil {
		return "", err
	}

	// Capture Pre-Turn Snapshot automatically for rollback & A/B audition
	beforeText := req.CurrentText
	if beforeText == "" && req.FilePath != "" {
		if t, _, err := o.store.ReadFile(req.FilePath); err == nil {
			beforeText = t
		}
	}
	var snapMap map[string]bool
	if req.FilePath != "" && (perm == PermWorkspaceAuto || perm == PermHostUnrestricted) {
		snapMap, _ = o.store.CreateTurnSnapshot(turnID, []string{req.FilePath})
	}
	tr := &TurnRecord{
		TurnID:         turnID,
		ConversationID: req.ConversationID,
		FilePath:       req.FilePath,
		Permission:     perm,
		Prompt:         req.Prompt,
		StartedAt:      time.Now().Format(time.RFC3339),
		BeforeText:     beforeText,
		SnapshotFiles:  snapMap,
	}
	if beforeText != "" {
		pctx, pcancel := context.WithTimeout(context.Background(), 4*time.Second)
		if a, err := o.eng.ParseAST(pctx, beforeText, false); err == nil {
			tr.BeforeAST = a
		}
		pcancel()
	}
	o.mu.Lock()
	o.turns[turnID] = tr
	o.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, o.cfg.AgyPath, args...)
	cmd.Dir = o.store.Root()
	setupProcGroup(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return "", err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		cancel()
		return "", err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		stdin.Close()
		stdout.Close()
		cancel()
		return "", err
	}
	if err := cmd.Start(); err != nil {
		cancel()
		return "", fmt.Errorf("failed to start agy: %w", err)
	}

	o.mu.Lock()
	o.active[turnID] = &activeRun{cancel: cancel, cmd: cmd}
	o.mu.Unlock()

	go o.pumpTurn(ctx, turnID, req, tr, cmd, stdin, stdout, stderr)
	return turnID, nil
}

func (o *Orchestrator) send(ev StreamEvent) {
	ev.Timestamp = time.Now().Format(time.RFC3339)
	if o.emit != nil {
		o.emit(ev)
	}
}

func (o *Orchestrator) pumpTurn(ctx context.Context, turnID string, req ChatRequest, tr *TurnRecord,
	cmd *exec.Cmd, stdin io.WriteCloser, stdout, stderr io.ReadCloser) {
	defer func() {
		o.mu.Lock()
		delete(o.active, turnID)
		o.mu.Unlock()
	}()

	o.send(StreamEvent{Type: "started", TurnID: turnID, ConversationID: req.ConversationID})

	// Build contextual arranging prompt instructing agy about permission tier & MCP tools
	var pb strings.Builder
	pb.WriteString("你是 Tymp Studio 内嵌的 Antigravity AI 编曲助手，精通 `.tymp` 文本记谱规范（`||` 严格列对齐、1列=1/16音符、§11 音区查表、`&r` 和弦相对标记、`@lN^±M` 单声部平行和声、`min7/dim7` 半减七和弦）。\n")
	if req.FilePath != "" {
		pb.WriteString(fmt.Sprintf("当前打开曲谱：%s\n", req.FilePath))
	}
	if req.SelectionNote != "" {
		pb.WriteString(fmt.Sprintf("用户当前选区：%s\n", req.SelectionNote))
	}
	switch req.Permission {
	case PermPlan:
		pb.WriteString("当前权限档位：plan（只读顾问）。请仅分析与给建议，不要修改文件。\n")
	case PermPatchReview:
		pb.WriteString("当前权限档位：patch-review（审批确认）。若需改动 `.tymp`，请调用 `tymp_propose_patch` 工具提交补丁草案供用户 A/B 试听与审批，勿直接覆盖磁盘原文件。\n")
	case PermWorkspaceAuto:
		pb.WriteString("当前权限档位：workspace-auto（工作区全自动）。可直接调用 `tymp_apply_patch_direct` / `tymp_apply_maintenance` / `tymp_export_artifact` 完成编辑与导出（已自动建立回合前快照）。\n")
	case PermHostUnrestricted:
		pb.WriteString("当前权限档位：host-unrestricted（主机完全权限）。可自主调用所有工作区与主机工具链完成任务（已自动建立回合前快照）。\n")
	}
	pb.WriteString("\n用户请求：\n")
	pb.WriteString(req.Prompt)

	inMsg, _ := json.Marshal(map[string]any{
		"type":    "user",
		"message": map[string]any{"role": "user", "content": pb.String()},
	})
	_, _ = stdin.Write(append(inMsg, '\n'))
	_ = stdin.Close()

	var errBuf strings.Builder
	go func() {
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			errBuf.WriteString(sc.Text())
			errBuf.WriteByte('\n')
		}
	}()

	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var obj map[string]any
		if json.Unmarshal([]byte(line), &obj) != nil {
			o.send(StreamEvent{Type: "delta", TurnID: turnID, Text: line + "\n"})
			continue
		}
		if cid, _ := obj["conversation_id"].(string); cid != "" {
			tr.ConversationID = cid
		} else if cid, _ := obj["session_id"].(string); cid != "" {
			tr.ConversationID = cid
		}
		evType, _ := obj["type"].(string)
		switch evType {
		case "thinking", "thought", "reasoning":
			txt := extractAnyText(obj)
			if txt != "" {
				o.send(StreamEvent{Type: "thought", TurnID: turnID, ConversationID: tr.ConversationID, Text: txt})
			}
		case "tool_use", "tool_call":
			tn, _ := obj["name"].(string)
			if tn == "" {
				tn, _ = obj["tool"].(string)
			}
			if tn != "" {
				tr.ToolCalls = append(tr.ToolCalls, tn)
			}
			o.send(StreamEvent{Type: "tool_call", TurnID: turnID, ToolName: tn, ToolArgs: obj["input"]})
		case "tool_result":
			tn, _ := obj["name"].(string)
			o.send(StreamEvent{Type: "tool_result", TurnID: turnID, ToolName: tn, Text: extractAnyText(obj)})
		case "error":
			o.send(StreamEvent{Type: "error", TurnID: turnID, Error: extractAnyText(obj)})
		default:
			txt := extractAnyText(obj)
			if txt != "" {
				o.send(StreamEvent{Type: "delta", TurnID: turnID, ConversationID: tr.ConversationID, Text: txt})
			}
		}
	}

	waitErr := cmd.Wait()
	tr.FinishedAt = time.Now().Format(time.RFC3339)

	// Detect direct file edits made during autonomous full-access turns for hot-reload + A/B preview
	var afterSHA string
	if req.FilePath != "" {
		if after, sha, err := o.store.ReadFile(req.FilePath); err == nil {
			afterSHA = sha
			if after != tr.BeforeText {
				tr.AfterText = after
				tr.Changed = true
				pctx, pcancel := context.WithTimeout(context.Background(), 4*time.Second)
				if a, err := o.eng.ParseAST(pctx, after, false); err == nil {
					tr.AfterAST = a
				}
				pcancel()
				o.send(StreamEvent{Type: "turn_applied", TurnID: turnID, ConversationID: tr.ConversationID, Turn: tr})
			}
		}
	}

	audit := AuditRecord{
		Timestamp:      time.Now().Format(time.RFC3339),
		TurnID:         turnID,
		SessionID:      req.SessionID,
		ConversationID: tr.ConversationID,
		Permission:     req.Permission,
		FilePath:       req.FilePath,
		Prompt:         req.Prompt,
		ToolCalls:      tr.ToolCalls,
		Changed:        tr.Changed,
		AfterSHA256:    afterSHA,
		Action:         "run",
	}
	if waitErr != nil && ctx.Err() == nil {
		msg := strings.TrimSpace(errBuf.String())
		if msg == "" {
			msg = waitErr.Error()
		}
		audit.Error = msg
		_ = o.store.AppendAudit(audit)
		o.send(StreamEvent{Type: "error", TurnID: turnID, ConversationID: tr.ConversationID, Error: msg})
		return
	}
	_ = o.store.AppendAudit(audit)
	o.send(StreamEvent{Type: "done", TurnID: turnID, ConversationID: tr.ConversationID, Turn: tr})
}

func extractAnyText(obj map[string]any) string {
	for _, k := range []string{"delta", "text", "content", "result", "error", "message"} {
		v, ok := obj[k]
		if !ok || v == nil {
			continue
		}
		switch tv := v.(type) {
		case string:
			if tv != "" {
				return tv
			}
		case map[string]any:
			if s := extractAnyText(tv); s != "" {
				return s
			}
		case []any:
			var sb strings.Builder
			for _, it := range tv {
				if m, ok := it.(map[string]any); ok {
					if s, ok := m["text"].(string); ok {
						sb.WriteString(s)
					}
				}
			}
			if sb.Len() > 0 {
				return sb.String()
			}
		}
	}
	return ""
}

func SHA256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

package ai

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/workspace"
)

//go:embed arranging_prompt.md
var embeddedArrangingPrompt string

// ArrangingPrompt returns the concise embedded .tymp AI arranging skill prompt.
func ArrangingPrompt() string {
	return embeddedArrangingPrompt
}

type TurnDraft struct {
	TurnID          string `json:"turnId"`
	WorkspaceRoot   string `json:"workspaceRoot,omitempty"`
	FilePath        string `json:"filePath"`
	Content         string `json:"content"`
	HasUnsavedDraft bool   `json:"hasUnsavedDraft"`
	DiskSHA256      string `json:"diskSha256,omitempty"`
	DiskMissing     bool   `json:"diskMissing,omitempty"`
}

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
	ErrWorkspaceMismatch     = errors.New("proposal or turn belongs to a different workspace")
	ErrProposalConflict      = errors.New("target file changed since AI proposal was generated")
	ErrProposalNotPending    = errors.New("AI proposal is no longer pending")
)

func sameRootPath(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

type Config struct {
	AgyPath           string
	DisableAI         bool
	AllowAIFullAccess bool
	SelfExePath       string
	StagingBaseURL    string // e.g. http://127.0.0.1:27880
	InternalToken     string // secret shared strictly with local --mcp child process
}

type ChatRequest struct {
	SessionID              string         `json:"sessionId,omitempty"`
	FilePath               string         `json:"filePath"`
	CurrentText            string         `json:"currentText,omitempty"`
	Prompt                 string         `json:"prompt"`
	ConversationID         string         `json:"conversationId,omitempty"`
	Model                  string         `json:"model,omitempty"`      // real agy model ID from `agy models` (empty = agy CLI default)
	Effort                 string         `json:"effort,omitempty"`     // low | medium | high | xhigh | max
	Permission             PermissionMode `json:"permission,omitempty"` // plan | patch-review | workspace-auto | host-unrestricted
	Sv2AutoPush            bool           `json:"sv2AutoPush,omitempty"`
	ExtraDirs              []string       `json:"extraDirs,omitempty"`
	SelectionNote          string         `json:"selectionNote,omitempty"`
	HasValidElevationToken bool           `json:"-"`
}

type StreamEvent struct {
	Type           string          `json:"type"`             // started | thought | delta | tool_call | tool_result | proposal | turn_applied | done | error
	Source         string          `json:"source,omitempty"` // local | cloud
	TurnID         string          `json:"turnId"`
	ConversationID string          `json:"conversationId,omitempty"`
	Model          string          `json:"model,omitempty"`
	Text           string          `json:"text,omitempty"`
	ToolName       string          `json:"toolName,omitempty"`
	ToolArgs       any             `json:"toolArgs,omitempty"`
	Proposal       *PatchProposal  `json:"proposal,omitempty"`
	Turn           *TurnRecord     `json:"turn,omitempty"`
	Error          string          `json:"error,omitempty"`
	Timestamp      string          `json:"timestamp"`
}

type PatchProposal struct {
	ID            string          `json:"id"`
	TurnID        string          `json:"turnId"`
	WorkspaceRoot string          `json:"workspaceRoot,omitempty"`
	FilePath      string          `json:"filePath"`
	BaseSHA256    string          `json:"baseSha256,omitempty"`
	BaseMissing   bool            `json:"baseMissing,omitempty"`
	AfterSHA256   string          `json:"afterSha256,omitempty"`
	Explanation   string          `json:"explanation"`
	OriginalText  string          `json:"originalText"`
	ProposedText  string          `json:"proposedText"`
	OriginalAST   json.RawMessage `json:"originalAst,omitempty"`
	PreviewAST    json.RawMessage `json:"previewAst,omitempty"`
	Status        string          `json:"status"` // pending | accepted | rejected
	CreatedAt     string          `json:"createdAt"`
	inFlight      bool
}

type TurnRecord struct {
	TurnID         string          `json:"turnId"`
	ConversationID string          `json:"conversationId,omitempty"`
	WorkspaceRoot  string          `json:"workspaceRoot,omitempty"`
	FilePath       string          `json:"filePath"`
	Permission     PermissionMode  `json:"permission"`
	RequestedModel string          `json:"requestedModel,omitempty"`
	Model          string          `json:"model,omitempty"`
	Prompt         string          `json:"prompt"`
	StartedAt      string          `json:"startedAt"`
	FinishedAt     string          `json:"finishedAt,omitempty"`
	BeforeText     string          `json:"beforeText,omitempty"`
	AfterText      string          `json:"afterText,omitempty"`
	BeforeAST      json.RawMessage `json:"beforeAst,omitempty"`
	AfterAST       json.RawMessage `json:"afterAst,omitempty"`
	Changed        bool            `json:"changed"`
	RolledBack     bool            `json:"rolledBack"`
	ToolCalls       []string        `json:"toolCalls,omitempty"`
	HasUnsavedDraft bool            `json:"hasUnsavedDraft,omitempty"`
	DiskSHA256      string          `json:"-"`
	DiskMissing     bool            `json:"-"`
	SnapshotFiles   map[string]bool `json:"-"`
}

type AuditRecord struct {
	Timestamp      string         `json:"timestamp"`
	TurnID         string         `json:"turnId"`
	SessionID      string         `json:"sessionId"`
	ConversationID string         `json:"conversationId,omitempty"`
	Permission     PermissionMode `json:"permission"`
	RequestedModel string         `json:"requestedModel,omitempty"`
	Model          string         `json:"model,omitempty"` // strictly runtime-confirmed model reported by agy stream-json
	FilePath       string         `json:"filePath"`
	Prompt         string         `json:"prompt"`
	ToolCalls      []string       `json:"toolCalls,omitempty"`
	Changed        bool           `json:"changed"`
	AfterSHA256    string         `json:"afterSha256,omitempty"`
	Action         string         `json:"action"` // run | accept_proposal | reject_proposal | rollback | kill
	Error          string         `json:"error,omitempty"`
}

type ModelInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type Status struct {
	HasAgy            bool        `json:"hasAgy"`
	Disabled          bool        `json:"disabled,omitempty"`
	AgyPath           string      `json:"agyPath"`
	AllowAIFullAccess bool        `json:"allowAiFullAccess"`
	ActiveTurnID      string      `json:"activeTurnId,omitempty"`
	DefaultModel      string      `json:"defaultModel,omitempty"`
	LastUsedModel     string      `json:"lastUsedModel,omitempty"`
	Models            []ModelInfo `json:"models,omitempty"`
}

type EmitFunc func(ev StreamEvent)

type Orchestrator struct {
	cfg     Config
	agyHint string
	store   *workspace.Store
	eng     *engine.Engine
	emit    EmitFunc

	mu            sync.RWMutex
	active        map[string]*activeRun
	proposals     map[string]*PatchProposal
	turns         map[string]*TurnRecord
	cachedModels  []ModelInfo
	modelsAt      time.Time
	lastUsedModel string
}

func (o *Orchestrator) SetStore(st *workspace.Store) {
	o.mu.Lock()
	o.store = st
	o.mu.Unlock()
}

type activeRun struct {
	cancel context.CancelFunc
	cmd    *exec.Cmd
}

func FindAgy(hint string) string {
	candidates := make([]string, 0, 8)
	if h := strings.TrimSpace(hint); h != "" {
		candidates = append(candidates, h)
	}
	if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
		candidates = append(candidates, filepath.Join(localApp, "agy", "bin", "agy.exe"))
	}
	if runtime.GOOS == "windows" {
		if prof := strings.TrimSpace(os.Getenv("USERPROFILE")); prof != "" {
			candidates = append(candidates, filepath.Join(prof, "AppData", "Local", "agy", "bin", "agy.exe"))
		}
	}
	if home := strings.TrimSpace(os.Getenv("HOME")); home != "" {
		candidates = append(candidates, filepath.Join(home, ".local", "bin", "agy"))
	}
	if runtime.GOOS != "windows" {
		candidates = append(candidates, "/usr/local/bin/agy", "/usr/bin/agy")
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	if p, err := exec.LookPath("agy"); err == nil {
		return p
	}
	return ""
}

func NewOrchestrator(cfg Config, store *workspace.Store, eng *engine.Engine, emit EmitFunc) *Orchestrator {
	hint := strings.TrimSpace(cfg.AgyPath)
	if cfg.DisableAI {
		cfg.AgyPath = ""
		cfg.AllowAIFullAccess = false
	} else {
		cfg.AgyPath = FindAgy(hint)
	}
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
		agyHint:   hint,
		store:     store,
		eng:       eng,
		emit:      emit,
		active:    make(map[string]*activeRun),
		proposals: make(map[string]*PatchProposal),
		turns:     make(map[string]*TurnRecord),
	}
}

// RecheckAgy dynamically re-scans the host for the agy CLI binary (unless AI is explicitly disabled).
func (o *Orchestrator) RecheckAgy() string {
	o.mu.RLock()
	disabled := o.cfg.DisableAI
	hint := o.agyHint
	o.mu.RUnlock()
	if disabled {
		return ""
	}
	found := FindAgy(hint)
	o.SetAgyPath(found)
	return found
}

// SetAgyPath updates the resolved agy CLI path and invalidates cached models if the path changed.
func (o *Orchestrator) SetAgyPath(path string) {
	o.mu.Lock()
	if !o.cfg.DisableAI && o.cfg.AgyPath != path {
		o.cfg.AgyPath = path
		o.cachedModels = nil
		o.modelsAt = time.Time{}
	}
	o.mu.Unlock()
}

func (o *Orchestrator) InternalToken() string { return o.cfg.InternalToken }
func (o *Orchestrator) SetStagingBaseURL(u string) {
	o.mu.Lock()
	o.cfg.StagingBaseURL = u
	o.mu.Unlock()
}
func (o *Orchestrator) StagingBaseURL() string {
	o.mu.RLock()
	defer o.mu.RUnlock()
	return o.cfg.StagingBaseURL
}
func (o *Orchestrator) HasTurn(turnID string) bool {
	o.mu.RLock()
	defer o.mu.RUnlock()
	_, ok := o.turns[strings.TrimSpace(turnID)]
	return ok
}

func (o *Orchestrator) Status() Status {
	o.mu.RLock()
	activeID := ""
	for k := range o.active {
		activeID = k
		break
	}
	models := append([]ModelInfo(nil), o.cachedModels...)
	lastModel := o.lastUsedModel
	agyPath := o.cfg.AgyPath
	disabled := o.cfg.DisableAI
	allowFull := o.cfg.AllowAIFullAccess
	o.mu.RUnlock()
	return Status{
		HasAgy:            agyPath != "",
		Disabled:          disabled,
		AgyPath:           agyPath,
		AllowAIFullAccess: allowFull,
		ActiveTurnID:      activeID,
		DefaultModel:      ReadAgyDefaultModel(),
		LastUsedModel:     lastModel,
		Models:            models,
	}
}

// ParseAgyModelsOutput parses `agy models` stdout lines (`<id>\t<displayName>`).
func ParseAgyModelsOutput(raw string) []ModelInfo {
	seen := make(map[string]bool)
	out := make([]ModelInfo, 0, 24)
	for _, ln := range strings.Split(raw, "\n") {
		ln = strings.TrimSpace(strings.TrimSuffix(ln, "\r"))
		if ln == "" || strings.HasPrefix(ln, "Fetching ") || strings.HasPrefix(ln, "Available ") {
			continue
		}
		var id, name string
		if tab := strings.IndexByte(ln, '\t'); tab > 0 {
			id = strings.TrimSpace(ln[:tab])
			name = strings.TrimSpace(ln[tab+1:])
		} else {
			fields := strings.Fields(ln)
			if len(fields) == 0 {
				continue
			}
			id = fields[0]
			if len(fields) > 1 {
				name = strings.TrimSpace(strings.Join(fields[1:], " "))
			}
		}
		if id == "" || strings.ContainsAny(id, " :\"'") || seen[id] {
			continue
		}
		if name == "" {
			name = id
		}
		seen[id] = true
		out = append(out, ModelInfo{ID: id, Name: name})
	}
	return out
}

// ReadAgyDefaultModel inspects standard Antigravity CLI settings.json locations for an explicit default model.
func ReadAgyDefaultModel() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	candidates := []string{
		filepath.Join(home, ".gemini", "antigravity-cli", "settings.json"),
		filepath.Join(home, ".gemini", "config", "settings.json"),
		filepath.Join(home, ".gemini", "antigravity", "settings.json"),
		filepath.Join(home, ".agy", "settings.json"),
		filepath.Join(home, ".antigravity", "settings.json"),
	}
	for _, p := range candidates {
		b, err := os.ReadFile(p)
		if err != nil || len(b) == 0 {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(b, &doc) != nil {
			continue
		}
		if m, ok := doc["model"].(string); ok && strings.TrimSpace(m) != "" {
			return strings.TrimSpace(m)
		}
	}
	return ""
}

// ListModels queries the real available model catalog from host `agy models` (cached for 5 minutes).
func (o *Orchestrator) ListModels(ctx context.Context, refresh bool) ([]ModelInfo, string, string, error) {
	o.mu.RLock()
	agyPath := o.cfg.AgyPath
	cached := append([]ModelInfo(nil), o.cachedModels...)
	fresh := len(cached) > 0 && time.Since(o.modelsAt) < 5*time.Minute
	lastModel := o.lastUsedModel
	o.mu.RUnlock()

	defModel := ReadAgyDefaultModel()
	if agyPath == "" {
		agyPath = o.RecheckAgy()
	}
	if agyPath == "" {
		return nil, defModel, lastModel, ErrAgyNotFound
	}
	if !refresh && fresh {
		return cached, defModel, lastModel, nil
	}

	cctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, agyPath, "models")
	var outBuf, errBuf strings.Builder
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		if len(cached) > 0 {
			return cached, defModel, lastModel, nil
		}
		detail := strings.TrimSpace(errBuf.String())
		if detail != "" {
			return nil, defModel, lastModel, fmt.Errorf("agy models failed: %w (%s)", err, detail)
		}
		return nil, defModel, lastModel, fmt.Errorf("agy models failed: %w", err)
	}
	parsed := ParseAgyModelsOutput(outBuf.String())
	if len(parsed) > 0 {
		o.mu.Lock()
		o.cachedModels = parsed
		o.modelsAt = time.Now()
		o.mu.Unlock()
	}
	return parsed, defModel, lastModel, nil
}

// BuildAgyArgs constructs strictly validated agy CLI arguments for each of the 4 permission tiers.
// Uses `--input-format stream-json --output-format stream-json` without `-p` so agy 1.5+ reads
// NDJSON prompts cleanly from stdin without `-p` consuming subsequent flags or hitting OS arg limits.
func BuildAgyArgs(req ChatRequest, cfg Config, mcpSettingsJSON string) ([]string, error) {
	model := strings.TrimSpace(req.Model)
	effort := strings.TrimSpace(req.Effort)
	if effort != "none" && effort != "low" && effort != "medium" && effort != "high" && effort != "max" && effort != "xhigh" {
		effort = "medium"
	}
	args := []string{
		"--input-format", "stream-json",
		"--output-format", "stream-json",
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	args = append(args, "--effort", effort)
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

func (o *Orchestrator) writeWorkspaceMcpPlugin(wsRoot, turnID string, perm PermissionMode, sv2Auto bool) func() {
	o.mu.RLock()
	baseURL := o.cfg.StagingBaseURL
	selfExe := o.cfg.SelfExePath
	tok := o.cfg.InternalToken
	o.mu.RUnlock()
	if strings.TrimSpace(wsRoot) == "" || strings.TrimSpace(selfExe) == "" {
		return nil
	}
	lowExe := strings.ToLower(selfExe)
	if strings.HasSuffix(lowExe, ".test") || strings.HasSuffix(lowExe, ".test.exe") {
		return nil
	}
	mcpArgs := []string{"--mcp", "--workspace", wsRoot, "--permission", string(perm), "--turn-id", turnID}
	if baseURL != "" {
		mcpArgs = append(mcpArgs, "--staging-url", baseURL)
	}
	if sv2Auto {
		mcpArgs = append(mcpArgs, "--sv2-auto-push")
	}
	env := map[string]string{
		"TYMP_MCP_TOKEN": tok,
	}
	cfgObj := map[string]any{
		"mcpServers": map[string]any{
			"tymp": map[string]any{
				"command": selfExe,
				"args":    mcpArgs,
				"env":     env,
			},
		},
	}
	cfgBytes, err := json.MarshalIndent(cfgObj, "", "  ")
	if err != nil {
		return nil
	}
	agentsDir := filepath.Join(wsRoot, ".agents")
	pluginsDir := filepath.Join(agentsDir, "plugins")
	plugDir := filepath.Join(pluginsDir, "tymp-studio-mcp")
	if err := os.MkdirAll(plugDir, 0o700); err != nil {
		return nil
	}
	_ = os.WriteFile(filepath.Join(plugDir, "plugin.json"), []byte("{\n  \"name\": \"tymp-studio-mcp\"\n}\n"), 0o600)
	if err := os.WriteFile(filepath.Join(plugDir, "mcp_config.json"), append(cfgBytes, '\n'), 0o600); err != nil {
		return nil
	}
	return func() {
		o.mu.RLock()
		stillActive := len(o.active) > 0
		o.mu.RUnlock()
		if stillActive {
			return
		}
		_ = os.RemoveAll(plugDir)
		// Only remove parent directories if they are empty (never disturb user's own .agents content).
		_ = os.Remove(pluginsDir)
		_ = os.Remove(agentsDir)
	}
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
	curStore := o.store
	if strings.TrimSpace(prop.WorkspaceRoot) == "" && curStore != nil {
		prop.WorkspaceRoot = curStore.Root()
	}
	if strings.TrimSpace(prop.BaseSHA256) == "" && !prop.BaseMissing {
		if prop.OriginalText != "" {
			prop.BaseSHA256 = sha256Hex(prop.OriginalText)
		} else if curStore != nil && prop.FilePath != "" && sameRootPath(prop.WorkspaceRoot, curStore.Root()) {
			if _, diskSHA, rerr := curStore.ReadFile(prop.FilePath); rerr == nil {
				prop.BaseSHA256 = diskSHA
			} else if errors.Is(rerr, workspace.ErrNotFound) {
				prop.BaseMissing = true
			}
		}
	}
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
	if prop.Status != "pending" || prop.inFlight {
		o.mu.Unlock()
		return nil, fmt.Errorf("%w (status=%s)", ErrProposalNotPending, prop.Status)
	}
	st := o.store
	if st == nil || (prop.WorkspaceRoot != "" && !sameRootPath(prop.WorkspaceRoot, st.Root())) {
		curRoot := ""
		if st != nil {
			curRoot = st.Root()
		}
		o.mu.Unlock()
		return nil, fmt.Errorf("%w: 提案生成于工作区 %q，当前工作区为 %q，已拒绝写入", ErrWorkspaceMismatch, prop.WorkspaceRoot, curRoot)
	}
	filePath := prop.FilePath
	proposedText := prop.ProposedText
	baseSHA := prop.BaseSHA256
	baseMissing := prop.BaseMissing
	if baseSHA == "" && !baseMissing && prop.OriginalText != "" {
		baseSHA = sha256Hex(prop.OriginalText)
	}
	if baseSHA == "" && !baseMissing {
		o.mu.Unlock()
		return nil, fmt.Errorf("%w: 提案缺少基线版本校验信息", ErrProposalConflict)
	}
	// Hold inFlight (NOT "accepted") while performing atomic compare-and-swap on disk
	prop.inFlight = true
	o.mu.Unlock()

	var sha string
	var err error
	if baseMissing {
		sha, err = st.CreateExclusive(filePath, proposedText)
		if errors.Is(err, workspace.ErrAlreadyExists) {
			err = fmt.Errorf("%w: 目标文件 %q 在生成提案后已被创建，已保留人工版本", ErrProposalConflict, filePath)
		}
	} else {
		sha, err = st.AtomicWriteIfMatch(filePath, proposedText, baseSHA, true, "ai-accept")
		if errors.Is(err, workspace.ErrConflict) {
			err = fmt.Errorf("%w: 文件 %q 在生成提案后已被人工修改，已保留人工版本", ErrProposalConflict, filePath)
		}
	}

	o.mu.Lock()
	prop.inFlight = false
	if err != nil {
		o.mu.Unlock()
		return nil, err
	}
	prop.Status = "accepted"
	prop.AfterSHA256 = sha
	turnID := prop.TurnID
	o.mu.Unlock()

	_ = st.AppendAudit(AuditRecord{
		Timestamp:   time.Now().Format(time.RFC3339),
		TurnID:      turnID,
		SessionID:   sessionID,
		Permission:  PermPatchReview,
		FilePath:    filePath,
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
	st := o.store
	if st == nil || (tr.WorkspaceRoot != "" && !sameRootPath(tr.WorkspaceRoot, st.Root())) {
		o.mu.Unlock()
		return nil, fmt.Errorf("%w: 回滚记录属于其他工作区", ErrWorkspaceMismatch)
	}
	o.mu.Unlock()

	if len(tr.SnapshotFiles) > 0 {
		if err := st.RollbackTurnSnapshot(turnID, tr.SnapshotFiles); err != nil {
			return nil, err
		}
	} else if tr.FilePath != "" && tr.BeforeText != "" {
		if _, err := st.AtomicWrite(tr.FilePath, tr.BeforeText, true, "ai-rollback"); err != nil {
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

// GetTurnDraft returns the live editor buffer captured when turnID started so local
// sandboxed --mcp tools inspect and patch the user's unsaved edits consistently.
func (o *Orchestrator) GetTurnDraft(turnID string) (*TurnDraft, bool) {
	o.mu.RLock()
	defer o.mu.RUnlock()
	tr, ok := o.turns[strings.TrimSpace(turnID)]
	if !ok || tr.FilePath == "" {
		return nil, false
	}
	return &TurnDraft{
		TurnID:          tr.TurnID,
		WorkspaceRoot:   tr.WorkspaceRoot,
		FilePath:        tr.FilePath,
		Content:         tr.BeforeText,
		HasUnsavedDraft: tr.HasUnsavedDraft,
		DiskSHA256:      tr.DiskSHA256,
		DiskMissing:     tr.DiskMissing,
	}, true
}

// StartChat starts an async streaming agy CLI turn and immediately returns the turnID.
func (o *Orchestrator) StartChat(req ChatRequest) (string, error) {
	o.mu.RLock()
	agyPath := o.cfg.AgyPath
	cfgCopy := o.cfg
	o.mu.RUnlock()
	if agyPath == "" {
		agyPath = o.RecheckAgy()
		cfgCopy.AgyPath = agyPath
	}
	if agyPath == "" {
		return "", ErrAgyNotFound
	}
	perm := req.Permission
	if perm == "" {
		perm = PermPatchReview
	}
	req.Permission = perm
	turnID := newID("turn")
	// agy 1.5+ rejects `"mcpServers"` inside `--settings`; pass MCP config via workspace `.agents/plugins/tymp-studio-mcp/mcp_config.json`.
	args, err := BuildAgyArgs(req, cfgCopy, "")
	if err != nil {
		return "", err
	}

	// Capture Pre-Turn Snapshot automatically for rollback, A/B audition & unsaved-draft MCP consistency
	var diskText, diskSHA string
	diskMissing := false
	if req.FilePath != "" {
		if t, sha, rerr := o.store.ReadFile(req.FilePath); rerr == nil {
			diskText = t
			diskSHA = sha
		} else if errors.Is(rerr, workspace.ErrNotFound) {
			diskMissing = true
		}
	}
	beforeText := req.CurrentText
	hasUnsavedDraft := false
	if beforeText != "" {
		hasUnsavedDraft = diskMissing || beforeText != diskText
	} else if req.FilePath != "" && !diskMissing {
		beforeText = diskText
	}
	var snapMap map[string]bool
	if req.FilePath != "" && (perm == PermWorkspaceAuto || perm == PermHostUnrestricted) {
		snapMap, _ = o.store.CreateTurnSnapshot(turnID, []string{req.FilePath})
	}
	o.mu.RLock()
	turnWsRoot := ""
	if o.store != nil {
		turnWsRoot = o.store.Root()
	}
	o.mu.RUnlock()
	reqModel := strings.TrimSpace(req.Model)
	tr := &TurnRecord{
		TurnID:          turnID,
		ConversationID:  req.ConversationID,
		WorkspaceRoot:   turnWsRoot,
		FilePath:        req.FilePath,
		Permission:      perm,
		RequestedModel:  reqModel,
		Model:           "", // populated ONLY when agy stream-json explicitly reports the runtime model
		Prompt:          req.Prompt,
		StartedAt:       time.Now().Format(time.RFC3339),
		BeforeText:      beforeText,
		HasUnsavedDraft: hasUnsavedDraft,
		DiskSHA256:      diskSHA,
		DiskMissing:     diskMissing,
		SnapshotFiles:   snapMap,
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

	cleanupPlugin := o.writeWorkspaceMcpPlugin(turnWsRoot, turnID, perm, req.Sv2AutoPush)
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, agyPath, args...)
	cmd.Dir = turnWsRoot
	setupProcGroup(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		if cleanupPlugin != nil {
			cleanupPlugin()
		}
		return "", err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		cancel()
		if cleanupPlugin != nil {
			cleanupPlugin()
		}
		return "", err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		stdin.Close()
		stdout.Close()
		cancel()
		if cleanupPlugin != nil {
			cleanupPlugin()
		}
		return "", err
	}
	if err := cmd.Start(); err != nil {
		cancel()
		if cleanupPlugin != nil {
			cleanupPlugin()
		}
		return "", fmt.Errorf("failed to start agy: %w", err)
	}

	o.mu.Lock()
	o.active[turnID] = &activeRun{cancel: cancel, cmd: cmd}
	o.mu.Unlock()

	go o.pumpTurn(ctx, turnID, req, tr, cmd, stdin, stdout, stderr, cleanupPlugin)
	return turnID, nil
}

func (o *Orchestrator) send(ev StreamEvent) {
	if ev.Source == "" {
		ev.Source = "local"
	}
	ev.Timestamp = time.Now().Format(time.RFC3339)
	if o.emit != nil {
		o.emit(ev)
	}
}

func (o *Orchestrator) pumpTurn(ctx context.Context, turnID string, req ChatRequest, tr *TurnRecord,
	cmd *exec.Cmd, stdin io.WriteCloser, stdout, stderr io.ReadCloser, cleanupPlugin func()) {
	defer func() {
		o.mu.Lock()
		delete(o.active, turnID)
		o.mu.Unlock()
		if cleanupPlugin != nil {
			cleanupPlugin()
		}
	}()

	o.send(StreamEvent{Type: "started", TurnID: turnID, ConversationID: req.ConversationID, Model: tr.Model})

	// Build contextual arranging prompt combining the embedded .tymp skill guide, live buffer status & permission tier
	var pb strings.Builder
	pb.WriteString(strings.TrimSpace(embeddedArrangingPrompt))
	pb.WriteString("\n\n## 当前会话上下文\n")
	if req.FilePath != "" {
		pb.WriteString(fmt.Sprintf("- 当前打开曲谱：`%s`\n", req.FilePath))
		if tr.HasUnsavedDraft {
			pb.WriteString("- **缓冲区状态：存在未保存编辑！** 请务必通过 `tymp_*` MCP 工具（`tymp_get_score_summary` / `tymp_read_region` / `tymp_validate` / `tymp_patch_lines`）读取与修补，它们会自动读取用户最新的未保存草稿，勿直接用 shell 读旧磁盘文件。\n")
		} else {
			pb.WriteString("- 缓冲区状态：与磁盘文件一致。\n")
		}
	}
	if req.SelectionNote != "" {
		pb.WriteString(fmt.Sprintf("- 用户当前选区：%s\n", req.SelectionNote))
	}
	switch req.Permission {
	case PermPlan:
		pb.WriteString("- 当前权限档位：`plan`（只读顾问）。仅分析、查阅规范（`tymp_get_rule`）、校验（`tymp_validate`）与给出建议，不要修改文件。\n")
	case PermPatchReview:
		pb.WriteString("- 当前权限档位：`patch-review`（审批确认）。局部修改优先调用 `tymp_patch_lines`，整曲新建/重构可调用 `tymp_propose_patch` 提交补丁草案供用户 Diff 与 A/B 试听审批，勿直接覆盖磁盘原文件。\n")
	case PermWorkspaceAuto:
		pb.WriteString("- 当前权限档位：`workspace-auto`（工作区全自动）。局部修改优先调用 `tymp_patch_lines`（设 `applyDirect: true` 直写，或省略以先供用户审批），亦可调用 `tymp_apply_patch_direct` / `tymp_apply_maintenance` / `tymp_export_artifact`（已自动建立回合前快照）。\n")
	case PermHostUnrestricted:
		pb.WriteString("- 当前权限档位：`host-unrestricted`（主机完全权限）。可自主调用 `tymp_patch_lines` 及所有工作区与主机工具链完成任务（已自动建立回合前快照）。\n")
	}
	pb.WriteString("\n## 用户请求\n")
	pb.WriteString(req.Prompt)

	inMsg, _ := json.Marshal(map[string]any{
		"event":   "user",
		"message": map[string]any{"role": "user", "content": pb.String()},
	})
	_, _ = stdin.Write(append(inMsg, '\n'))
	_ = stdin.Close()

	var errBuf strings.Builder
	stderrDone := make(chan struct{})
	go func() {
		defer close(stderrDone)
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			errBuf.WriteString(sc.Text())
			errBuf.WriteByte('\n')
		}
	}()

	streamedText := false
	streamErr := ""
	terminalErrEmitted := false
	emittedToolSteps := make(map[int]bool)

	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var obj map[string]any
		if json.Unmarshal([]byte(line), &obj) != nil {
			streamedText = true
			o.send(StreamEvent{Type: "delta", TurnID: turnID, Text: line + "\n"})
			continue
		}
		if cid := extractConversationID(obj); cid != "" {
			tr.ConversationID = cid
		}
		if rm := extractEventModel(obj); rm != "" && rm != tr.Model {
			tr.Model = rm
			o.mu.Lock()
			o.lastUsedModel = rm
			o.mu.Unlock()
		}

		// Modern agy 1.5+ stream-json protocol uses `"event": "init" | "step_update" | "result" | "error"`.
		if evName, _ := obj["event"].(string); evName != "" {
			switch evName {
			case "init":
				if tr.Model != "" || tr.ConversationID != "" {
					o.send(StreamEvent{Type: "started", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model})
				}
			case "step_update":
				su, _ := obj["step_update"].(map[string]any)
				if su == nil {
					break
				}
				stepType, _ := su["step_type"].(string)
				state, _ := su["state"].(string)
				stepIdx := -1
				if idxF, ok := su["step_index"].(float64); ok {
					stepIdx = int(idxF)
				}
				switch stepType {
				case "user_input":
					// Do not echo the user prompt back as assistant output.
				case "agent_response":
					if th := firstNonEmptyString(su, "thought_delta", "thinking_delta", "reasoning_delta"); th != "" {
						o.send(StreamEvent{Type: "thought", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Text: th})
					}
					if td := firstNonEmptyString(su, "text_delta", "delta", "text"); td != "" {
						streamedText = true
						o.send(StreamEvent{Type: "delta", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Text: td})
					}
				case "thinking", "thought", "reasoning":
					if th := firstNonEmptyString(su, "thought_delta", "thinking_delta", "reasoning_delta", "text_delta", "delta", "text"); th != "" {
						o.send(StreamEvent{Type: "thought", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Text: th})
					}
				case "tool":
					toolName, _ := su["tool_name"].(string)
					var toolArgs any
					if ti, ok := su["tool_info"].(map[string]any); ok {
						if toolName == "" {
							toolName, _ = ti["name"].(string)
						}
						if p, exists := ti["parameters"]; exists {
							toolArgs = p
						} else if p, exists := ti["input"]; exists {
							toolArgs = p
						} else if p, exists := ti["arguments"]; exists {
							toolArgs = p
						}
					}
					if strings.EqualFold(state, "ACTIVE") || (stepIdx >= 0 && !emittedToolSteps[stepIdx]) {
						if stepIdx < 0 || !emittedToolSteps[stepIdx] {
							if stepIdx >= 0 {
								emittedToolSteps[stepIdx] = true
							}
							if toolName != "" {
								tr.ToolCalls = append(tr.ToolCalls, toolName)
							}
							o.send(StreamEvent{Type: "tool_call", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, ToolName: toolName, ToolArgs: toolArgs})
						}
					}
					if strings.EqualFold(state, "DONE") || strings.EqualFold(state, "ERROR") {
						resTxt := firstNonEmptyString(su, "error", "output", "tool_result", "text_delta")
						o.send(StreamEvent{Type: "tool_result", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, ToolName: toolName, Text: resTxt})
					}
				default:
					if td := firstNonEmptyString(su, "text_delta"); td != "" {
						streamedText = true
						o.send(StreamEvent{Type: "delta", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Text: td})
					}
				}
			case "result":
				res, _ := obj["result"].(map[string]any)
				if res == nil {
					break
				}
				status, _ := res["status"].(string)
				errStr, _ := res["error"].(string)
				if strings.EqualFold(status, "ERROR") || strings.TrimSpace(errStr) != "" {
					msg := strings.TrimSpace(errStr)
					if msg == "" {
						msg = "agy CLI returned error status"
					}
					streamErr = msg
					terminalErrEmitted = true
					o.send(StreamEvent{Type: "error", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Error: msg})
				} else if !streamedText {
					if respStr, _ := res["response"].(string); respStr != "" {
						streamedText = true
						o.send(StreamEvent{Type: "delta", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Text: respStr})
					}
				}
			case "error":
				msg := strings.TrimSpace(extractAnyText(obj))
				if msg == "" {
					msg = "agy CLI error"
				}
				streamErr = msg
				terminalErrEmitted = true
				o.send(StreamEvent{Type: "error", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Error: msg})
			}
			continue
		}

		// Legacy `"type"` stream-json compatibility (older CLIs / unit-test mocks).
		evType, _ := obj["type"].(string)
		switch evType {
		case "thinking", "thought", "reasoning":
			txt := extractAnyText(obj)
			if txt != "" {
				o.send(StreamEvent{Type: "thought", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Text: txt})
			}
		case "tool_use", "tool_call":
			tn, _ := obj["name"].(string)
			if tn == "" {
				tn, _ = obj["tool"].(string)
			}
			if tn != "" {
				tr.ToolCalls = append(tr.ToolCalls, tn)
			}
			o.send(StreamEvent{Type: "tool_call", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, ToolName: tn, ToolArgs: obj["input"]})
		case "tool_result":
			tn, _ := obj["name"].(string)
			o.send(StreamEvent{Type: "tool_result", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, ToolName: tn, Text: extractAnyText(obj)})
		case "error":
			msg := strings.TrimSpace(extractAnyText(obj))
			if msg == "" {
				msg = "agy CLI error"
			}
			streamErr = msg
			terminalErrEmitted = true
			o.send(StreamEvent{Type: "error", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Error: msg})
		default:
			txt := extractAnyText(obj)
			if txt != "" {
				streamedText = true
				o.send(StreamEvent{Type: "delta", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Text: txt})
			} else if evType == "system" || evType == "init" {
				if tr.Model != "" {
					o.send(StreamEvent{Type: "started", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model})
				}
			}
		}
	}

	waitErr := cmd.Wait()
	<-stderrDone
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

	if tr.Model != "" {
		o.mu.Lock()
		o.lastUsedModel = tr.Model
		o.mu.Unlock()
	}
	audit := AuditRecord{
		Timestamp:      time.Now().Format(time.RFC3339),
		TurnID:         turnID,
		SessionID:      req.SessionID,
		ConversationID: tr.ConversationID,
		Permission:     req.Permission,
		RequestedModel: tr.RequestedModel,
		Model:          tr.Model, // empty if runtime did not report a model
		FilePath:       req.FilePath,
		Prompt:         req.Prompt,
		ToolCalls:      tr.ToolCalls,
		Changed:        tr.Changed,
		AfterSHA256:    afterSHA,
		Action:         "run",
	}
	if (waitErr != nil && ctx.Err() == nil) || streamErr != "" {
		msg := streamErr
		if msg == "" {
			msg = strings.TrimSpace(errBuf.String())
		}
		if msg == "" && waitErr != nil {
			msg = waitErr.Error()
		}
		audit.Error = msg
		_ = o.store.AppendAudit(audit)
		if !terminalErrEmitted {
			o.send(StreamEvent{Type: "error", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Error: msg})
		}
		return
	}
	_ = o.store.AppendAudit(audit)
	o.send(StreamEvent{Type: "done", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Turn: tr})
}

func firstNonEmptyString(obj map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := obj[k].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

func extractConversationID(obj map[string]any) string {
	for _, k := range []string{"conversation_id", "session_id", "conversationId"} {
		if s, ok := obj[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	for _, nest := range []string{"init", "step_update", "result", "session", "metadata"} {
		if sub, ok := obj[nest].(map[string]any); ok {
			if s := extractConversationID(sub); s != "" {
				return s
			}
		}
	}
	return ""
}

func extractEventModel(obj map[string]any) string {
	for _, k := range []string{"model", "model_id", "modelId", "modelName", "model_name"} {
		if s, ok := obj[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	for _, nest := range []string{"init", "step_update", "message", "metadata", "result", "usage", "session", "data"} {
		if sub, ok := obj[nest].(map[string]any); ok {
			if s := extractEventModel(sub); s != "" {
				return s
			}
		}
	}
	return ""
}

func extractAnyText(obj map[string]any) string {
	for _, k := range []string{"text_delta", "thought_delta", "thinking_delta", "reasoning_delta", "delta", "text", "response", "content", "result", "error", "message"} {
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

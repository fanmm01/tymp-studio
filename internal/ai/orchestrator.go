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
	ErrArtifactNotFound      = errors.New("AI artifact not found")
	ErrArtifactAccessDenied  = errors.New("AI artifact path outside allowed conversation directory")
	ErrArtifactTooLarge      = errors.New("AI artifact exceeds maximum readable size (512 KiB)")
)

const maxArtifactSizeBytes int64 = 512 * 1024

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
	BrainBaseDir      string // optional override for ~/.gemini/antigravity-cli/brain (used in tests)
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

type ArtifactInfo struct {
	ID             string `json:"id"`
	TurnID         string `json:"turnId"`
	ConversationID string `json:"conversationId"`
	Name           string `json:"name"`
	Title          string `json:"title"`
	Kind           string `json:"kind"` // plan | walkthrough | markdown
	SizeBytes      int64  `json:"sizeBytes"`
	UpdatedAt      string `json:"updatedAt"`
}

type ArtifactContent struct {
	ArtifactInfo
	Content string `json:"content"`
}

type artifactEntry struct {
	info    ArtifactInfo
	absPath string
}

type StreamEvent struct {
	Type           string          `json:"type"`             // started | thought | delta | tool_call | tool_result | artifact | proposal | turn_applied | done | error
	Source         string          `json:"source,omitempty"` // local | cloud
	TurnID         string          `json:"turnId"`
	ConversationID string          `json:"conversationId,omitempty"`
	Model          string          `json:"model,omitempty"`
	Text           string          `json:"text,omitempty"`
	ToolName       string          `json:"toolName,omitempty"`
	ToolArgs       any             `json:"toolArgs,omitempty"`
	Artifact       *ArtifactInfo   `json:"artifact,omitempty"`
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
	RolledBack      bool            `json:"rolledBack"`
	ToolCalls       []string        `json:"toolCalls,omitempty"`
	Artifacts       []*ArtifactInfo `json:"artifacts,omitempty"`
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

	mu             sync.RWMutex
	active         map[string]*activeRun
	proposals      map[string]*PatchProposal
	turns          map[string]*TurnRecord
	artifacts      map[string]*artifactEntry
	artifactByPath map[string]string
	cachedModels   []ModelInfo
	modelsAt       time.Time
	lastUsedModel  string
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
		cfg:            cfg,
		agyHint:        hint,
		store:          store,
		eng:            eng,
		emit:           emit,
		active:         make(map[string]*activeRun),
		proposals:      make(map[string]*PatchProposal),
		turns:          make(map[string]*TurnRecord),
		artifacts:      make(map[string]*artifactEntry),
		artifactByPath: make(map[string]string),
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

// ModelHasEffortSuffix returns true when an agy model ID already embeds a fixed
// thinking effort tier suffix (e.g. `gemini-4-neon-xhigh`, `claude-sonnet-5-5-high`).
// agy 1.5+ rejects passing `--effort` alongside such models.
func ModelHasEffortSuffix(model string) bool {
	m := strings.ToLower(strings.TrimSpace(model))
	if m == "" {
		return false
	}
	for _, suf := range []string{"-none", "-low", "-medium", "-high", "-xhigh", "-max"} {
		if strings.HasSuffix(m, suf) {
			return true
		}
	}
	return false
}

// BuildAgyArgs constructs strictly validated agy CLI arguments for each of the 4 permission tiers.
// Uses `--input-format stream-json --output-format stream-json` without `-p` so agy 1.5+ reads
// NDJSON prompts cleanly from stdin without `-p` consuming subsequent flags or hitting OS arg limits.
func BuildAgyArgs(req ChatRequest, cfg Config, settingsPath string) ([]string, error) {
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
	effectiveModel := model
	if effectiveModel == "" {
		effectiveModel = ReadAgyDefaultModel()
	}
	if !ModelHasEffortSuffix(effectiveModel) {
		args = append(args, "--effort", effort)
	}
	if strings.TrimSpace(settingsPath) != "" {
		args = append(args, "--settings", strings.TrimSpace(settingsPath))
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

func (o *Orchestrator) writeWorkspaceMcpPlugin(wsRoot, turnID string, perm PermissionMode, sv2Auto bool) (string, func()) {
	o.mu.RLock()
	baseURL := o.cfg.StagingBaseURL
	selfExe := o.cfg.SelfExePath
	tok := o.cfg.InternalToken
	o.mu.RUnlock()
	if strings.TrimSpace(wsRoot) == "" || strings.TrimSpace(selfExe) == "" {
		return "", nil
	}
	lowExe := strings.ToLower(selfExe)
	if strings.HasSuffix(lowExe, ".test") || strings.HasSuffix(lowExe, ".test.exe") {
		return "", nil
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
		return "", nil
	}
	// Strictly allowlist ONLY Tymp Studio's own MCP server so headless agy 1.5+ does not
	// auto-deny tymp_* tools without an interactive terminal. Never opens shell/host permissions.
	settingsObj := map[string]any{
		"permissions": map[string]any{
			"allow": []string{
				"mcp(tymp-studio-mcp_tymp/*)",
				"mcp(tymp-studio-mcp_tymp)",
			},
		},
	}
	settingsBytes, err := json.MarshalIndent(settingsObj, "", "  ")
	if err != nil {
		return "", nil
	}
	agentsDir := filepath.Join(wsRoot, ".agents")
	pluginsDir := filepath.Join(agentsDir, "plugins")
	plugDir := filepath.Join(pluginsDir, "tymp-studio-mcp")
	if err := os.MkdirAll(plugDir, 0o700); err != nil {
		return "", nil
	}
	_ = os.WriteFile(filepath.Join(plugDir, "plugin.json"), []byte("{\n  \"name\": \"tymp-studio-mcp\"\n}\n"), 0o600)
	if err := os.WriteFile(filepath.Join(plugDir, "mcp_config.json"), append(cfgBytes, '\n'), 0o600); err != nil {
		return "", nil
	}
	settingsPath := filepath.Join(plugDir, "session_settings.json")
	if err := os.WriteFile(settingsPath, append(settingsBytes, '\n'), 0o600); err != nil {
		settingsPath = ""
	}
	return settingsPath, func() {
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

	settingsPath, cleanupPlugin := o.writeWorkspaceMcpPlugin(turnWsRoot, turnID, perm, req.Sv2AutoPush)
	if settingsPath != "" {
		args, err = BuildAgyArgs(req, cfgCopy, settingsPath)
		if err != nil {
			if cleanupPlugin != nil {
				cleanupPlugin()
			}
			return "", err
		}
	}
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

	turnStartedAt := time.Now()
	streamedText := false
	streamErr := ""
	lastToolErr := ""
	terminalErrEmitted := false
	emittedToolSteps := make(map[int]bool)
	emittedArtifacts := make(map[string]bool)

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
					rawToolName, _ := su["tool_name"].(string)
					var toolArgs any
					ti, _ := su["tool_info"].(map[string]any)
					if ti != nil {
						if rawToolName == "" {
							rawToolName, _ = ti["name"].(string)
						}
						if p, exists := ti["parameters"]; exists {
							toolArgs = p
						} else if p, exists := ti["input"]; exists {
							toolArgs = p
						} else if p, exists := ti["arguments"]; exists {
							toolArgs = p
						}
					}
					displayToolName := resolveDisplayToolName(rawToolName, toolArgs)
					if strings.EqualFold(state, "ACTIVE") || (stepIdx >= 0 && !emittedToolSteps[stepIdx]) {
						if stepIdx < 0 || !emittedToolSteps[stepIdx] {
							if stepIdx >= 0 {
								emittedToolSteps[stepIdx] = true
							}
							if displayToolName != "" {
								tr.ToolCalls = append(tr.ToolCalls, displayToolName)
							}
							o.send(StreamEvent{Type: "tool_call", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, ToolName: displayToolName, ToolArgs: toolArgs})
						}
					}
					if strings.EqualFold(state, "DONE") || strings.EqualFold(state, "ERROR") {
						toolErr := extractToolError(su, ti, strings.EqualFold(state, "ERROR"))
						resTxt := extractToolOutput(su, ti)
						if toolErr != "" {
							if displayToolName != "" && !strings.Contains(toolErr, displayToolName) {
								lastToolErr = displayToolName + ": " + toolErr
							} else {
								lastToolErr = toolErr
							}
						}
						o.send(StreamEvent{
							Type:           "tool_result",
							TurnID:         turnID,
							ConversationID: tr.ConversationID,
							Model:          tr.Model,
							ToolName:       displayToolName,
							Text:           resTxt,
							Error:          toolErr,
						})
						if strings.EqualFold(state, "DONE") && tr.ConversationID != "" && isArtifactWriterTool(rawToolName) {
							if targetPath := extractToolTargetPath(toolArgs); targetPath != "" {
								if art, updated := o.registerArtifact(turnID, tr.ConversationID, targetPath); art != nil && (updated || !emittedArtifacts[art.ID]) {
									emittedArtifacts[art.ID] = true
									appendUniqueArtifact(tr, art)
									o.send(StreamEvent{Type: "artifact", TurnID: turnID, ConversationID: tr.ConversationID, Model: tr.Model, Artifact: art})
								}
							}
						}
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
			tn = resolveDisplayToolName(tn, obj["input"])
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

	// Sweep conversation brain directory for any Markdown plans/artifacts written during this turn.
	if tr.ConversationID != "" {
		o.scanConversationArtifacts(turnID, tr.ConversationID, turnStartedAt, emittedArtifacts, tr)
	}

	if waitErr == nil && streamErr == "" && !streamedText && !tr.Changed && len(tr.Artifacts) == 0 && lastToolErr != "" {
		streamErr = "AI 工具调用失败，未能生成回复：" + lastToolErr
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

func resolveDisplayToolName(rawName string, toolArgs any) string {
	name := strings.TrimSpace(rawName)
	if !strings.EqualFold(name, "call_mcp_tool") {
		return name
	}
	if m, ok := toolArgs.(map[string]any); ok {
		for _, k := range []string{"ToolName", "tool_name", "toolName", "name"} {
			if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return name
}

func extractNestedString(v any) string {
	switch tv := v.(type) {
	case string:
		return strings.TrimSpace(tv)
	case map[string]any:
		for _, k := range []string{"message", "error", "detail", "reason", "text"} {
			if s := extractNestedString(tv[k]); s != "" {
				return s
			}
		}
	}
	return ""
}

func extractToolError(su, ti map[string]any, isErrState bool) string {
	for _, k := range []string{"error", "error_message", "status_message"} {
		if s := extractNestedString(su[k]); s != "" {
			return s
		}
	}
	if ti != nil {
		for _, k := range []string{"error", "error_message", "status_message"} {
			if s := extractNestedString(ti[k]); s != "" {
				return s
			}
		}
	}
	if isErrState {
		if s := extractNestedString(su["message"]); s != "" {
			return s
		}
		if ti != nil {
			if s := extractNestedString(ti["message"]); s != "" {
				return s
			}
		}
		return "工具执行失败"
	}
	return ""
}

func extractToolOutput(su, ti map[string]any) string {
	if s := firstNonEmptyString(su, "output", "tool_result", "text_delta"); s != "" {
		return s
	}
	if ti != nil {
		for _, k := range []string{"output", "result", "response"} {
			if s, ok := ti[k].(string); ok && s != "" {
				return s
			}
		}
	}
	return ""
}

func isArtifactWriterTool(rawName string) bool {
	switch strings.ToLower(strings.TrimSpace(rawName)) {
	case "write_file", "replace_file_content", "multi_replace_file_content", "edit_file":
		return true
	default:
		return false
	}
}

func extractToolTargetPath(toolArgs any) string {
	m, ok := toolArgs.(map[string]any)
	if !ok {
		return ""
	}
	for _, k := range []string{"Path", "TargetFile", "path", "file_path", "filePath"} {
		if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func appendUniqueArtifact(tr *TurnRecord, art *ArtifactInfo) {
	if tr == nil || art == nil {
		return
	}
	cp := *art
	for i, existing := range tr.Artifacts {
		if existing != nil && existing.ID == cp.ID {
			tr.Artifacts[i] = &cp
			return
		}
	}
	tr.Artifacts = append(tr.Artifacts, &cp)
}

func isValidConversationID(convID string) bool {
	if convID == "" || convID == "." || convID == ".." || len(convID) > 128 {
		return false
	}
	for _, r := range convID {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			continue
		}
		return false
	}
	return true
}

func isAllowedArtifactExt(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".md", ".markdown", ".txt":
		return true
	default:
		return false
	}
}

// SetBrainBaseDir overrides the base directory scanned for agy conversation artifacts (used in tests).
func (o *Orchestrator) SetBrainBaseDir(dir string) {
	o.mu.Lock()
	o.cfg.BrainBaseDir = strings.TrimSpace(dir)
	o.mu.Unlock()
}

func (o *Orchestrator) brainConvDir(convID string) (string, error) {
	convID = strings.TrimSpace(convID)
	if !isValidConversationID(convID) {
		return "", ErrArtifactAccessDenied
	}
	o.mu.RLock()
	base := strings.TrimSpace(o.cfg.BrainBaseDir)
	o.mu.RUnlock()
	if base == "" {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return "", ErrArtifactAccessDenied
		}
		base = filepath.Join(home, ".gemini", "antigravity-cli", "brain")
	}
	return filepath.Join(base, convID), nil
}

func (o *Orchestrator) validateArtifactPath(convID, rawPath string) (string, os.FileInfo, error) {
	rawPath = strings.TrimSpace(rawPath)
	if rawPath == "" || !isAllowedArtifactExt(rawPath) {
		return "", nil, ErrArtifactAccessDenied
	}
	cleanTarget := filepath.Clean(rawPath)
	if !filepath.IsAbs(cleanTarget) {
		return "", nil, ErrArtifactAccessDenied
	}
	convDir, err := o.brainConvDir(convID)
	if err != nil {
		return "", nil, err
	}
	realConvDir, err := filepath.EvalSymlinks(convDir)
	if err != nil {
		return "", nil, ErrArtifactNotFound
	}
	realTarget, err := filepath.EvalSymlinks(cleanTarget)
	if err != nil {
		return "", nil, ErrArtifactNotFound
	}
	if !isAllowedArtifactExt(realTarget) {
		return "", nil, ErrArtifactAccessDenied
	}
	rel, err := filepath.Rel(realConvDir, realTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return "", nil, ErrArtifactAccessDenied
	}
	for _, seg := range strings.Split(filepath.ToSlash(rel), "/") {
		if seg == "" || strings.HasPrefix(seg, ".") {
			return "", nil, ErrArtifactAccessDenied
		}
	}
	st, err := os.Stat(realTarget)
	if err != nil {
		return "", nil, ErrArtifactNotFound
	}
	if st.IsDir() || !st.Mode().IsRegular() {
		return "", nil, ErrArtifactAccessDenied
	}
	if st.Size() > maxArtifactSizeBytes {
		return "", nil, ErrArtifactTooLarge
	}
	return realTarget, st, nil
}

func extractMarkdownTitle(data []byte, fallback string) string {
	for _, ln := range strings.Split(string(data), "\n") {
		t := strings.TrimSpace(strings.TrimSuffix(ln, "\r"))
		if strings.HasPrefix(t, "# ") {
			h := strings.TrimSpace(strings.TrimPrefix(t, "# "))
			if h != "" {
				return h
			}
		}
	}
	return fallback
}

func classifyArtifactKind(name string) string {
	low := strings.ToLower(name)
	switch {
	case strings.Contains(low, "plan"):
		return "plan"
	case strings.Contains(low, "walkthrough"):
		return "walkthrough"
	default:
		return "markdown"
	}
}

func canonicalArtifactKey(convID, realPath string) string {
	p := filepath.Clean(realPath)
	if runtime.GOOS == "windows" {
		p = strings.ToLower(p)
	}
	return convID + "::" + p
}

func (o *Orchestrator) registerArtifact(turnID, convID, rawPath string) (*ArtifactInfo, bool) {
	realTarget, st, err := o.validateArtifactPath(convID, rawPath)
	if err != nil {
		return nil, false
	}
	f, err := os.Open(realTarget)
	if err != nil {
		return nil, false
	}
	head, _ := io.ReadAll(io.LimitReader(f, 8192))
	_ = f.Close()

	name := filepath.Base(realTarget)
	title := extractMarkdownTitle(head, name)
	kind := classifyArtifactKind(name)
	updatedAt := st.ModTime().UTC().Format(time.RFC3339)
	key := canonicalArtifactKey(convID, realTarget)

	o.mu.Lock()
	defer o.mu.Unlock()
	if existingID, ok := o.artifactByPath[key]; ok {
		if entry, exists := o.artifacts[existingID]; exists {
			changed := entry.info.SizeBytes != st.Size() || entry.info.UpdatedAt != updatedAt || entry.info.Title != title
			entry.info.TurnID = turnID
			entry.info.Title = title
			entry.info.SizeBytes = st.Size()
			entry.info.UpdatedAt = updatedAt
			cp := entry.info
			return &cp, changed
		}
	}
	id := newID("art")
	info := ArtifactInfo{
		ID:             id,
		TurnID:         turnID,
		ConversationID: convID,
		Name:           name,
		Title:          title,
		Kind:           kind,
		SizeBytes:      st.Size(),
		UpdatedAt:      updatedAt,
	}
	o.artifacts[id] = &artifactEntry{info: info, absPath: realTarget}
	o.artifactByPath[key] = id
	cp := info
	return &cp, true
}

func (o *Orchestrator) scanConversationArtifacts(turnID, convID string, turnStartedAt time.Time, emitted map[string]bool, tr *TurnRecord) {
	convDir, err := o.brainConvDir(convID)
	if err != nil {
		return
	}
	entries, err := os.ReadDir(convDir)
	if err != nil {
		return
	}
	cutoff := turnStartedAt.Add(-2 * time.Second)
	for _, de := range entries {
		if de.IsDir() || strings.HasPrefix(de.Name(), ".") {
			continue
		}
		if !isAllowedArtifactExt(de.Name()) {
			continue
		}
		fullPath := filepath.Join(convDir, de.Name())
		st, serr := de.Info()
		if serr != nil {
			continue
		}
		art, changed := o.registerArtifact(turnID, convID, fullPath)
		if art == nil {
			continue
		}
		modifiedInTurn := !st.ModTime().Before(cutoff)
		if (modifiedInTurn || changed) && !emitted[art.ID] {
			emitted[art.ID] = true
			appendUniqueArtifact(tr, art)
			o.send(StreamEvent{
				Type:           "artifact",
				TurnID:         turnID,
				ConversationID: convID,
				Model:          tr.Model,
				Artifact:       art,
			})
		}
	}
}

// GetArtifact safely loads an allowlisted AI artifact by opaque ID after re-validating symlink/boundary/size checks.
func (o *Orchestrator) GetArtifact(id string) (*ArtifactContent, error) {
	id = strings.TrimSpace(id)
	o.mu.RLock()
	entry, ok := o.artifacts[id]
	var info ArtifactInfo
	var absPath string
	if ok && entry != nil {
		info = entry.info
		absPath = entry.absPath
	}
	o.mu.RUnlock()
	if !ok {
		return nil, ErrArtifactNotFound
	}
	realTarget, st, err := o.validateArtifactPath(info.ConversationID, absPath)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(realTarget)
	if err != nil {
		return nil, ErrArtifactNotFound
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxArtifactSizeBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxArtifactSizeBytes {
		return nil, ErrArtifactTooLarge
	}
	info.SizeBytes = st.Size()
	info.UpdatedAt = st.ModTime().UTC().Format(time.RFC3339)
	info.Title = extractMarkdownTitle(data, info.Name)
	return &ArtifactContent{
		ArtifactInfo: info,
		Content:      string(data),
	}, nil
}

// OpenArtifactExternal opens a previously allowlisted AI artifact using the desktop OS default viewer.
func (o *Orchestrator) OpenArtifactExternal(id string) error {
	id = strings.TrimSpace(id)
	o.mu.RLock()
	entry, ok := o.artifacts[id]
	var info ArtifactInfo
	var absPath string
	if ok && entry != nil {
		info = entry.info
		absPath = entry.absPath
	}
	o.mu.RUnlock()
	if !ok {
		return ErrArtifactNotFound
	}
	realTarget, _, err := o.validateArtifactPath(info.ConversationID, absPath)
	if err != nil {
		return err
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		// explorer.exe takes exact literal file path without cmd.exe shell parsing.
		cmd = exec.Command("explorer.exe", realTarget)
	case "darwin":
		cmd = exec.Command("open", realTarget)
	default:
		cmd = exec.Command("xdg-open", realTarget)
	}
	return cmd.Start()
}

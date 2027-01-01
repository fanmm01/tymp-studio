package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/audio"
	"tymp-studio/internal/audiotools"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/desktopupdater"
	"tymp-studio/internal/desktopwin"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
	"tymp-studio/internal/svs"
	"tymp-studio/internal/syncclient"
	"tymp-studio/internal/workspace"
)

// Version identifies the Tymp Studio / tymp-server application release version.
const Version = "1.7.5"

type Options struct {
	WorkspaceDir      string
	CoreDir           string
	MuseScore4Path    string
	SoundFontPath      string
	Sv2BridgeDir       string
	SVSDir             string
	SVSPython          string
	AgyPath            string
	DisableAI         bool
	DisableRegister   bool
	AllowAIFullAccess bool
	IsDesktop          bool
	CloudConfigPath    string // optional override for desktop cloud_sync.json (used in tests)
	ExternalConfigPath string // optional override for desktop external_recent.json (used in tests)
	WorkspaceStatePath string // optional desktop workspace_state.json path for remembering chosen workspace
	UpdatesDir         string // optional override for desktop updater cache dir (used in tests)
	BrainBaseDir       string // optional override for ~/.gemini/antigravity-cli/brain (used in tests)
	AuthConfig         auth.Config
}

type Event struct {
	Topic string `json:"topic"` // ai | file_changed | job
	Owner string `json:"-"`     // empty = root/admin/local only; non-empty = specific registered username
	Data  any    `json:"data"`
}

var ErrWorkspaceMismatch = errors.New("workspace root mismatch")

func sameWorkspaceRoot(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

type Service struct {
	Opts      Options
	Auth      *auth.Manager
	storeMu   sync.RWMutex
	Store     *workspace.Store
	Engine    *engine.Engine
	SvpExp    *sv2.Exporter
	Sv2Bridge *sv2.BridgeClient
	Converter *converter.Pipeline
	Audio      *audio.Server
	SVS        *svs.Manager
	AudioTools *audiotools.Manager
	AI         *ai.Orchestrator
	Cloud          *syncclient.Manager      // non-nil strictly in desktop GUI mode (IsDesktop=true)
	ExtFiles       *ExternalFileRegistry    // non-nil strictly in desktop GUI mode (IsDesktop=true)
	DesktopUpdater *desktopupdater.Manager  // non-nil strictly in desktop GUI mode (IsDesktop=true)

	subMu sync.RWMutex
	subs  map[int]func(Event)
	subID int

	owner    string // empty for root/admin/local service; username for scoped per-user view
	parent   *Service
	userMu   sync.Mutex
	userSvcs map[string]*Service
}

func (s *Service) currentStore() *workspace.Store {
	s.storeMu.RLock()
	st := s.Store
	s.storeMu.RUnlock()
	return st
}

type SystemInfo struct {
	Version           string                 `json:"version"`
	Mode              string                 `json:"mode"` // desktop | web
	WorkspaceRoot     string                 `json:"workspaceRoot"`
	AuthEnabled       bool                   `json:"authEnabled"`
	AllowAIFullAccess bool                   `json:"allowAiFullAccess"`
	Capabilities      converter.Capabilities `json:"capabilities"`
	SoundFont         audio.SoundFontInfo    `json:"soundFont"`
	AI                ai.Status              `json:"ai"`
	Sv2BridgeDir      string                 `json:"sv2BridgeDir"`
}

type FileReadResult struct {
	Path        string                 `json:"path"`
	DisplayPath string                 `json:"displayPath,omitempty"`
	IsExternal  bool                   `json:"isExternal,omitempty"`
	Content     string                 `json:"content"`
	SHA256      string                 `json:"sha256"`
	Meta        *workspace.ProjectMeta `json:"meta"`
	AST         json.RawMessage        `json:"ast"`
	ParseError  string                 `json:"parseError,omitempty"`
}

type ImportResult struct {
	File *FileReadResult `json:"file"`
	Log  string          `json:"log"`
}

type ToolResult struct {
	Content string          `json:"content"`
	Log     string          `json:"log"`
	AST     json.RawMessage `json:"ast"`
}

func NewService(opts Options) (*Service, error) {
	if opts.IsDesktop {
		opts.AuthConfig.Enabled = false
		opts.AuthConfig.BindAddr = "127.0.0.1:0"
		opts.AllowAIFullAccess = true // local desktop user owns the machine
		opts.AuthConfig.AllowAIFullAccess = true
	}
	if opts.DisableAI {
		opts.AllowAIFullAccess = false
		opts.AuthConfig.AllowAIFullAccess = false
	}
	if err := auth.ValidateStartup(opts.AuthConfig); err != nil {
		return nil, err
	}
	store, err := workspace.NewStore(opts.WorkspaceDir)
	if err != nil {
		return nil, err
	}
	if !opts.IsDesktop && opts.AuthConfig.Enabled {
		if strings.TrimSpace(opts.AuthConfig.UsersFilePath) == "" {
			opts.AuthConfig.UsersFilePath = filepath.Join(store.Root(), ".tymp-users.json")
		}
		if strings.TrimSpace(opts.AuthConfig.SessionsFilePath) == "" {
			opts.AuthConfig.SessionsFilePath = filepath.Join(store.Root(), ".tymp-sessions.json")
		}
		if !opts.DisableRegister {
			opts.AuthConfig.AllowRegister = true
		}
	}
	authMgr, err := auth.NewManager(opts.AuthConfig)
	if err != nil {
		return nil, err
	}
	eng := engine.New(opts.CoreDir)
	svpExp := sv2.NewExporter(eng)
	sv2Dir := strings.TrimSpace(opts.Sv2BridgeDir)
	if sv2Dir == "" && opts.IsDesktop {
		sv2Dir = sv2.ResolveDesktopBridgeDir("")
	}
	bridge := sv2.NewBridgeClient(sv2Dir, svpExp)
	conv := converter.New(eng, svpExp, opts.MuseScore4Path)
	aud := audio.NewServer(opts.SoundFontPath)
	// v1.5.4: DiffSinger SVS voicebanks reside client-side (Android native, Desktop local, Web OPFS).
	// Headless servers leave SVS disabled by default unless explicitly opted in via --svs-dir.
	var svsMgr *svs.Manager
	if opts.IsDesktop || strings.TrimSpace(opts.SVSDir) != "" {
		svsMgr = svs.NewManager(svs.Options{
			DataDir:    opts.SVSDir,
			PythonPath: opts.SVSPython,
		})
	}
	audioToolsMgr := audiotools.NewManager(audiotools.Options{
		PythonPath: opts.SVSPython,
	})

	s := &Service{
		Opts:       opts,
		Auth:       authMgr,
		Store:      store,
		Engine:     eng,
		SvpExp:     svpExp,
		Sv2Bridge:  bridge,
		Converter:  conv,
		Audio:      aud,
		SVS:        svsMgr,
		AudioTools: audioToolsMgr,
		subs:       make(map[int]func(Event)),
		userSvcs:   make(map[string]*Service),
	}
	s.AI = ai.NewOrchestrator(ai.Config{
		AgyPath:           opts.AgyPath,
		DisableAI:         opts.DisableAI,
		AllowAIFullAccess: opts.AllowAIFullAccess,
		BrainBaseDir:      opts.BrainBaseDir,
	}, store, eng, func(ev ai.StreamEvent) {
		s.Broadcast(Event{Topic: "ai", Data: ev})
		if ev.Type == "turn_applied" && ev.Turn != nil {
			s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{"path": ev.Turn.FilePath, "source": "ai"}})
		}
	})
	if opts.IsDesktop {
		s.ExtFiles = NewExternalFileRegistry(opts.ExternalConfigPath)
		s.DesktopUpdater = desktopupdater.New(opts.UpdatesDir, func(ev desktopupdater.ProgressEvent) {
			s.Broadcast(Event{Topic: "desktop_update_progress", Data: ev})
		})
		s.Cloud = syncclient.NewManager(opts.CloudConfigPath, func(path, source, sha string) {
			s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{
				"path":          path,
				"source":        source,
				"sha256":        sha,
				"workspaceRoot": s.currentStore().Root(),
			}})
		})
		s.Cloud.SetStatusCallback(func() string {
			return s.currentStore().Root()
		}, func(st syncclient.Status) {
			s.Broadcast(Event{Topic: "cloud_status", Data: st})
		})
		s.Cloud.SetAIEventCallback(func(ev ai.StreamEvent) {
			ev.Source = "cloud"
			// Fill missing ASTs locally when connected to a lightweight `--core none` remote server.
			if ev.Type == "proposal" && ev.Proposal != nil {
				pctx, pcancel := context.WithTimeout(context.Background(), 4*time.Second)
				if ev.Proposal.OriginalText != "" && len(ev.Proposal.OriginalAST) == 0 {
					if a, err := s.Engine.ParseAST(pctx, ev.Proposal.OriginalText, false); err == nil {
						ev.Proposal.OriginalAST = a
					}
				}
				if ev.Proposal.ProposedText != "" && len(ev.Proposal.PreviewAST) == 0 {
					if a, err := s.Engine.ParseAST(pctx, ev.Proposal.ProposedText, false); err == nil {
						ev.Proposal.PreviewAST = a
					}
				}
				pcancel()
			}
			// Mirror remote workspace-auto edits onto the local desktop workspace with a pre-write snapshot.
			if ev.Type == "turn_applied" && ev.Turn != nil && ev.Turn.Changed && ev.Turn.FilePath != "" && !IsExternalHandle(ev.Turn.FilePath) && ev.Turn.AfterText != "" {
				if st := s.currentStore(); st != nil {
					if sha, err := st.AtomicWrite(ev.Turn.FilePath, ev.Turn.AfterText, true, "cloud-ai-auto"); err == nil {
						if s.Cloud != nil {
							s.Cloud.RecordMirrorBaseline(st, ev.Turn.FilePath, sha)
						}
						pctx, pcancel := context.WithTimeout(context.Background(), 4*time.Second)
						if len(ev.Turn.BeforeAST) == 0 && ev.Turn.BeforeText != "" {
							if a, perr := s.Engine.ParseAST(pctx, ev.Turn.BeforeText, false); perr == nil {
								ev.Turn.BeforeAST = a
							}
						}
						if len(ev.Turn.AfterAST) == 0 {
							if a, perr := s.Engine.ParseAST(pctx, ev.Turn.AfterText, false); perr == nil {
								ev.Turn.AfterAST = a
							}
						}
						pcancel()
						s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{
							"path":          ev.Turn.FilePath,
							"source":        "cloud-ai",
							"sha256":        sha,
							"workspaceRoot": st.Root(),
						}})
					}
				}
			}
			s.Broadcast(Event{Topic: "ai", Data: ev})
		})
	}
	return s, nil
}

func (s *Service) Close() {
	if s.AI != nil {
		s.AI.KillAll()
	}
	s.userMu.Lock()
	for _, u := range s.userSvcs {
		if u.AI != nil {
			u.AI.KillAll()
		}
	}
	s.userMu.Unlock()
	if s.Cloud != nil {
		s.Cloud.Close()
	}
	if s.DesktopUpdater != nil {
		s.DesktopUpdater.Close()
	}
	if s.SVS != nil {
		s.SVS.Close()
	}
	if s.AudioTools != nil {
		s.AudioTools.Close()
	}
	if s.Engine != nil {
		s.Engine.Close()
	}
}

// RecheckAgy dynamically re-probes the host for the agy CLI binary and propagates the result
// across the root service and all cached per-user sub-services.
func (s *Service) RecheckAgy() string {
	rootSvc := s
	if s.parent != nil {
		rootSvc = s.parent
	}
	found := rootSvc.AI.RecheckAgy()
	rootSvc.userMu.Lock()
	for _, u := range rootSvc.userSvcs {
		u.AI.SetAgyPath(found)
	}
	rootSvc.userMu.Unlock()
	return found
}

func (s *Service) Subscribe(fn func(Event)) func() {
	s.subMu.Lock()
	id := s.subID
	s.subID++
	s.subs[id] = fn
	s.subMu.Unlock()
	return func() {
		s.subMu.Lock()
		delete(s.subs, id)
		s.subMu.Unlock()
	}
}

func (s *Service) Broadcast(ev Event) {
	if s.parent != nil {
		if ev.Owner == "" {
			ev.Owner = s.owner
		}
		s.parent.Broadcast(ev)
		return
	}
	s.subMu.RLock()
	fns := make([]func(Event), 0, len(s.subs))
	for _, fn := range s.subs {
		fns = append(fns, fn)
	}
	s.subMu.RUnlock()
	for _, fn := range fns {
		fn(ev)
	}
}

// ForSession returns an isolated per-user Service rooted at <workspace>/users/<username>/
// for registered RoleUser accounts, or the root Service for admin/local desktop sessions.
func (s *Service) ForSession(sess *auth.Session) (*Service, error) {
	if sess == nil || sess.Role != auth.RoleUser || sess.Username == "" {
		return s, nil
	}
	uname := auth.NormalizeUsername(sess.Username)
	if !auth.IsValidUsername(uname) {
		return nil, auth.ErrInvalidUsername
	}
	rootSvc := s
	if s.parent != nil {
		rootSvc = s.parent
	}
	rootSvc.userMu.Lock()
	defer rootSvc.userMu.Unlock()
	if existing, ok := rootSvc.userSvcs[uname]; ok {
		if base := rootSvc.AI.StagingBaseURL(); base != "" && existing.AI.StagingBaseURL() != base {
			existing.AI.SetStagingBaseURL(base)
		}
		return existing, nil
	}
	userDir := filepath.Join(rootSvc.currentStore().Root(), "users", uname)
	userStore, err := workspace.NewStore(userDir)
	if err != nil {
		return nil, err
	}
	uOpts := rootSvc.Opts
	uOpts.WorkspaceDir = userStore.Root()
	uOpts.AllowAIFullAccess = false // non-admin registered users can never unlock host-unrestricted mode
	uSvc := &Service{
		Opts:      uOpts,
		Auth:      rootSvc.Auth,
		Store:     userStore,
		Engine:    rootSvc.Engine,
		SvpExp:    rootSvc.SvpExp,
		Sv2Bridge: rootSvc.Sv2Bridge,
		Converter: rootSvc.Converter,
		Audio:      rootSvc.Audio,
		SVS:        rootSvc.SVS,
		AudioTools: rootSvc.AudioTools,
		owner:      uname,
		parent:    rootSvc,
	}
	agyPath := rootSvc.AI.Status().AgyPath
	if agyPath == "" {
		agyPath = rootSvc.Opts.AgyPath
	}
	uSvc.AI = ai.NewOrchestrator(ai.Config{
		AgyPath:           agyPath,
		DisableAI:         rootSvc.Opts.DisableAI,
		AllowAIFullAccess: false,
		ScopedUser:        true,
		StagingBaseURL:    rootSvc.AI.StagingBaseURL(),
		// Intentionally omit InternalToken so each user orchestrator mints an isolated secret.
		BrainBaseDir: rootSvc.Opts.BrainBaseDir,
	}, userStore, rootSvc.Engine, func(ev ai.StreamEvent) {
		rootSvc.Broadcast(Event{Topic: "ai", Owner: uname, Data: ev})
		if ev.Type == "turn_applied" && ev.Turn != nil {
			rootSvc.Broadcast(Event{Topic: "file_changed", Owner: uname, Data: map[string]string{"path": ev.Turn.FilePath, "source": "ai"}})
		}
	})
	rootSvc.userSvcs[uname] = uSvc
	return uSvc, nil
}

// FindTurnDraft looks up a turn's live unsaved draft across root and per-user AI orchestrators.
func (s *Service) FindTurnDraft(turnID string) (*ai.TurnDraft, bool) {
	if d, ok := s.AI.GetTurnDraft(turnID); ok {
		return d, true
	}
	s.userMu.Lock()
	defer s.userMu.Unlock()
	for _, u := range s.userSvcs {
		if d, ok := u.AI.GetTurnDraft(turnID); ok {
			return d, true
		}
	}
	return nil, false
}

// ValidateInternalToken verifies that tok is a valid MCP callback token strictly for the
// orchestrator owning turnID (preventing cross-tenant or unowned callback injection).
func (s *Service) ValidateInternalToken(turnID, tok string) bool {
	turnID = strings.TrimSpace(turnID)
	tok = strings.TrimSpace(tok)
	if turnID == "" || tok == "" {
		return false
	}
	if s.AI.ValidateTurnToken(turnID, tok) {
		return true
	}
	s.userMu.Lock()
	defer s.userMu.Unlock()
	for _, u := range s.userSvcs {
		if u.AI.ValidateTurnToken(turnID, tok) {
			return true
		}
	}
	return false
}

// RegisterProposal routes an internal --mcp staged proposal strictly to whichever orchestrator
// owns prop.TurnID. Empty or unknown turnIDs are rejected rather than falling back to root s.AI.
func (s *Service) RegisterProposal(prop *ai.PatchProposal) (*ai.PatchProposal, error) {
	if prop == nil || strings.TrimSpace(prop.TurnID) == "" {
		return nil, ai.ErrTurnNotFound
	}
	if s.AI.HasTurn(prop.TurnID) {
		return s.AI.RegisterProposal(prop)
	}
	s.userMu.Lock()
	var target *ai.Orchestrator
	for _, u := range s.userSvcs {
		if u.AI.HasTurn(prop.TurnID) {
			target = u.AI
			break
		}
	}
	s.userMu.Unlock()
	if target != nil {
		return target.RegisterProposal(prop)
	}
	return nil, ai.ErrTurnNotFound
}

func (s *Service) GetSystemInfo() SystemInfo {
	mode := "web"
	if s.Opts.IsDesktop {
		mode = "desktop"
	}
	st := s.currentStore()
	rootDir := ""
	if st != nil {
		rootDir = st.Root()
	}
	return SystemInfo{
		Version:           Version,
		Mode:              mode,
		WorkspaceRoot:     rootDir,
		AuthEnabled:       s.Auth.Enabled(),
		AllowAIFullAccess: s.Opts.AllowAIFullAccess,
		Capabilities:      s.Converter.Capabilities(),
		SoundFont:         s.Audio.Info(),
		AI:                s.AI.Status(),
		Sv2BridgeDir:      s.Sv2Bridge.Dir(),
	}
}

func (s *Service) ListFiles(dir string) ([]workspace.Entry, error) {
	return s.currentStore().ListFiles(dir)
}

// OpenScoreRaw reads a score and its sidecar metadata without invoking the C99 AST daemon.
// Used by lightweight mobile sync (?raw=1) and zero-core cloud relay deployments.
func (s *Service) OpenScoreRaw(rel string) (*FileReadResult, error) {
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return nil, workspace.ErrPathEscape
		}
		content, sha, absPath, err := s.ExtFiles.ReadFile(rel)
		if err != nil {
			return nil, err
		}
		meta, _ := s.ExtFiles.LoadMeta(rel)
		return &FileReadResult{
			Path:        rel,
			DisplayPath: absPath,
			IsExternal:  true,
			Content:     content,
			SHA256:      sha,
			Meta:        meta,
			AST:         json.RawMessage(`{"version":1,"parseMs":0,"headWidth":64,"works":[],"voices":[],"rows":[],"groups":[],"timeSegs":[],"chords":[],"marks":[],"directions":[],"diagnostics":[]}`),
		}, nil
	}
	st := s.currentStore()
	content, sha, err := st.ReadFile(rel)
	if err != nil {
		return nil, err
	}
	meta, _ := st.LoadMeta(rel)
	return &FileReadResult{
		Path:    rel,
		Content: content,
		SHA256:  sha,
		Meta:    meta,
		AST:     json.RawMessage(`{"version":1,"parseMs":0,"headWidth":64,"works":[],"voices":[],"rows":[],"groups":[],"timeSegs":[],"chords":[],"marks":[],"directions":[],"diagnostics":[]}`),
	}, nil
}

func (s *Service) OpenScore(ctx context.Context, rel string) (*FileReadResult, error) {
	var (
		content     string
		sha         string
		displayPath string
		isExternal  bool
		meta        *workspace.ProjectMeta
		err         error
	)
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return nil, workspace.ErrPathEscape
		}
		content, sha, displayPath, err = s.ExtFiles.ReadFile(rel)
		if err != nil {
			return nil, err
		}
		isExternal = true
		meta, _ = s.ExtFiles.LoadMeta(rel)
	} else {
		st := s.currentStore()
		content, sha, err = st.ReadFile(rel)
		if err != nil {
			return nil, err
		}
		meta, _ = st.LoadMeta(rel)
	}
	ast, err := s.Engine.ParseAST(ctx, content, false)
	parseErr := ""
	if err != nil {
		parseErr = err.Error()
		ast = json.RawMessage(`{"version":1,"parseMs":0,"headWidth":64,"works":[],"voices":[],"rows":[],"groups":[],"timeSegs":[],"chords":[],"marks":[],"directions":[],"diagnostics":[]}`)
	}
	return &FileReadResult{
		Path:        rel,
		DisplayPath: displayPath,
		IsExternal:  isExternal,
		Content:     content,
		SHA256:      sha,
		Meta:        meta,
		AST:         ast,
		ParseError:  parseErr,
	}, nil
}

// OpenExternalFile registers and opens any `.tymp`/`.txt` file outside the workspace for in-place editing (desktop only).
func (s *Service) OpenExternalFile(ctx context.Context, absPath string) (*FileReadResult, error) {
	if !s.Opts.IsDesktop || s.ExtFiles == nil {
		return nil, workspace.ErrPathEscape
	}
	entry, err := s.ExtFiles.Register(absPath, false)
	if err != nil {
		return nil, err
	}
	return s.OpenScore(ctx, entry.Handle)
}

// SaveAsExternalFile writes score content to any user-chosen `.tymp`/`.txt` path outside the workspace (desktop only).
func (s *Service) SaveAsExternalFile(ctx context.Context, absPath, content string, meta *workspace.ProjectMeta) (*FileReadResult, error) {
	if !s.Opts.IsDesktop || s.ExtFiles == nil {
		return nil, workspace.ErrPathEscape
	}
	entry, err := s.ExtFiles.Register(absPath, true)
	if err != nil {
		return nil, err
	}
	if _, err := s.ExtFiles.AtomicWriteIfMatch(entry.Handle, content, "", true, "save-as"); err != nil {
		return nil, err
	}
	if meta != nil {
		_ = s.ExtFiles.SaveMeta(entry.Handle, meta)
	}
	return s.OpenScore(ctx, entry.Handle)
}

// ListRecentExternalFiles returns recently opened desktop external `.tymp` files.
func (s *Service) ListRecentExternalFiles() ([]ExternalFileEntry, error) {
	if !s.Opts.IsDesktop || s.ExtFiles == nil {
		return nil, workspace.ErrPathEscape
	}
	return s.ExtFiles.ListRecent(), nil
}

// ImportLocalFile imports a score directly from a local file path into the workspace (zero HTTP multipart overhead).
func (s *Service) ImportLocalFile(ctx context.Context, absPath, targetRel, parts string) (*ImportResult, error) {
	info, err := os.Stat(absPath)
	if err != nil {
		return nil, fmt.Errorf("无法读取文件: %w", err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("不能导入文件夹，请改用「打开文件夹」切换工作区")
	}
	if info.Size() == 0 {
		return nil, fmt.Errorf("源文件为空（0 字节），已拒绝导入")
	}
	tympText, logStr, err := s.Converter.ImportToTymp(ctx, absPath, parts)
	if err != nil {
		return nil, err
	}
	if len(tympText) == 0 {
		return nil, fmt.Errorf("转换结果为空（0 字节），已拒绝覆盖工作区")
	}
	if strings.TrimSpace(targetRel) == "" {
		base := filepath.Base(absPath)
		targetRel = strings.TrimSuffix(base, filepath.Ext(base)) + ".tymp"
	}
	if _, err := s.SaveScore(targetRel, tympText, "import"); err != nil {
		return nil, err
	}
	res, err := s.OpenScore(ctx, targetRel)
	if err != nil {
		return nil, err
	}
	return &ImportResult{File: res, Log: logStr}, nil
}

// InspectSvpLocal inspects a local `.svp` project file without modifying the workspace.
func (s *Service) InspectSvpLocal(absPath string) (*converter.SvpInspectResult, error) {
	return s.Converter.InspectSvpFile(absPath)
}

// ImportSvpLocal converts a local `.svp` file with explicit options, saves it into the workspace, and opens it.
func (s *Service) ImportSvpLocal(ctx context.Context, absPath string, opts converter.SvpImportOptions) (*ImportResult, error) {
	convRes, err := s.Converter.ImportSvpFile(absPath, opts)
	if err != nil {
		return nil, err
	}
	if len(convRes.TympText) == 0 {
		return nil, fmt.Errorf("SVP 转换结果为空（0 字节），已拒绝覆盖工作区")
	}
	targetRel := strings.TrimSpace(opts.TargetPath)
	if targetRel == "" {
		base := filepath.Base(absPath)
		targetRel = strings.TrimSuffix(base, filepath.Ext(base)) + ".tymp"
	}
	if !strings.HasSuffix(strings.ToLower(targetRel), ".tymp") {
		targetRel += ".tymp"
	}
	if _, err := s.SaveScore(targetRel, convRes.TympText, "import"); err != nil {
		return nil, err
	}
	res, err := s.OpenScore(ctx, targetRel)
	if err != nil {
		return nil, err
	}
	return &ImportResult{File: res, Log: convRes.Log}, nil
}

// SwitchWorkspace switches the active workspace root directory (desktop mode only).
func (s *Service) SwitchWorkspace(absDir string) (string, error) {
	if !s.Opts.IsDesktop {
		return "", fmt.Errorf("Web 服务端模式禁止在运行期切换工作区根目录")
	}
	st, err := workspace.NewStore(absDir)
	if err != nil {
		return "", err
	}
	s.storeMu.Lock()
	s.Store = st
	s.Opts.WorkspaceDir = st.Root()
	s.storeMu.Unlock()
	if s.AI != nil {
		s.AI.SetStore(st)
	}
	if s.Opts.IsDesktop && s.Opts.WorkspaceStatePath != "" {
		_ = desktopwin.SaveLastWorkspace(s.Opts.WorkspaceStatePath, st.Root())
	}
	s.Broadcast(Event{Topic: "workspace_changed", Data: map[string]string{"root": st.Root()}})
	return st.Root(), nil
}

func (s *Service) SaveScore(rel, content string, reason string) (string, error) {
	return s.SaveScoreChecked(rel, content, "", "", reason)
}

// SaveScoreChecked verifies optional workspaceRoot & expectedSHA atomically before writing.
func (s *Service) SaveScoreChecked(rel, content, expectedSHA, workspaceRoot, reason string) (string, error) {
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return "", workspace.ErrPathEscape
		}
		sha, err := s.ExtFiles.AtomicWriteIfMatch(rel, content, expectedSHA, true, reason)
		if err != nil {
			return "", err
		}
		s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{
			"path":   rel,
			"source": "save",
			"sha256": sha,
		}})
		return sha, nil
	}
	st := s.currentStore()
	if strings.TrimSpace(workspaceRoot) != "" && !sameWorkspaceRoot(workspaceRoot, st.Root()) {
		return "", fmt.Errorf("%w: 请求工作区 %q 与当前活动工作区 %q 不一致，已拒绝写入", ErrWorkspaceMismatch, workspaceRoot, st.Root())
	}
	sha, err := st.AtomicWriteIfMatch(rel, content, expectedSHA, true, reason)
	if err != nil {
		return "", err
	}
	s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{
		"path":          rel,
		"source":        "save",
		"sha256":        sha,
		"workspaceRoot": st.Root(),
	}})
	return sha, nil
}

// CreateScoreRawExclusive atomically creates a new file only if it does not already exist (O_CREATE|O_EXCL).
// Used by hybrid/mobile sync (`If-None-Match: *` / `createOnly: true`) so creating a score with the same
// path never overwrites an existing remote original.
func (s *Service) CreateScoreRawExclusive(rel, content, workspaceRoot string) (string, error) {
	if IsExternalHandle(rel) {
		return "", workspace.ErrPathEscape
	}
	st := s.currentStore()
	if strings.TrimSpace(workspaceRoot) != "" && !sameWorkspaceRoot(workspaceRoot, st.Root()) {
		return "", fmt.Errorf("%w: 请求工作区 %q 与当前活动工作区 %q 不一致，已拒绝创建", ErrWorkspaceMismatch, workspaceRoot, st.Root())
	}
	sha, err := st.CreateExclusive(rel, content)
	if err != nil {
		return "", err
	}
	s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{
		"path":          rel,
		"source":        "create",
		"sha256":        sha,
		"workspaceRoot": st.Root(),
	}})
	return sha, nil
}

// DeleteScoreChecked removes a file after validating optional workspaceRoot and expectedSHA.
func (s *Service) DeleteScoreChecked(rel, expectedSHA, workspaceRoot string) error {
	if IsExternalHandle(rel) {
		return workspace.ErrPathEscape
	}
	st := s.currentStore()
	if strings.TrimSpace(workspaceRoot) != "" && !sameWorkspaceRoot(workspaceRoot, st.Root()) {
		return fmt.Errorf("%w: 请求工作区 %q 与当前活动工作区 %q 不一致，已拒绝删除", ErrWorkspaceMismatch, workspaceRoot, st.Root())
	}
	if err := st.DeleteFileIfMatch(rel, expectedSHA); err != nil {
		return err
	}
	s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{
		"path":          rel,
		"source":        "delete",
		"workspaceRoot": st.Root(),
	}})
	return nil
}

func (s *Service) CreateScore(ctx context.Context, rel string, spec engine.NewScoreSpec) (*FileReadResult, error) {
	if strings.TrimSpace(rel) == "" {
		return nil, fmt.Errorf("文件名不能为空")
	}
	if IsExternalHandle(rel) {
		return nil, workspace.ErrPathEscape
	}
	if !strings.HasSuffix(strings.ToLower(rel), ".tymp") && !strings.HasSuffix(strings.ToLower(rel), ".txt") {
		rel += ".tymp"
	}
	b := spec.Beats
	bt := spec.BeatType
	if b == 0 {
		b = 4
	}
	if bt == 0 {
		bt = 4
	}
	if err := engine.ValidateMeter(b, bt); err != nil {
		return nil, err
	}
	txt := engine.GenerateNewScore(spec)
	st := s.currentStore()
	if _, err := st.CreateExclusive(rel, txt); err != nil {
		if errors.Is(err, workspace.ErrAlreadyExists) {
			return nil, fmt.Errorf("%w: 文件 %q 已存在，为防止覆盖原稿已拒绝新建", workspace.ErrAlreadyExists, rel)
		}
		return nil, err
	}
	return s.OpenScore(ctx, rel)
}

func (s *Service) ParseAST(ctx context.Context, content string, nolyrics bool) (json.RawMessage, error) {
	return s.Engine.ParseAST(ctx, content, nolyrics)
}

func (s *Service) ListInstruments() (json.RawMessage, error) {
	return s.Engine.ListInstruments()
}

func (s *Service) RunTool(ctx context.Context, content, subcmd string, args []string) (*ToolResult, error) {
	updated, logStr, err := s.Engine.RunToolOnText(ctx, content, subcmd, args...)
	if err != nil {
		return nil, err
	}
	ast, err := s.Engine.ParseAST(ctx, updated, false)
	if err != nil {
		return nil, err
	}
	return &ToolResult{Content: updated, Log: logStr, AST: ast}, nil
}

func (s *Service) RenderJianpu(ctx context.Context, content string, opts jianpu.Options) (*jianpu.Result, error) {
	ast, err := s.Engine.ParseAST(ctx, content, !opts.ShowLyrics)
	if err != nil {
		return nil, err
	}
	return jianpu.RenderSVG(ast, opts)
}

func (s *Service) ExportToWorkspace(ctx context.Context, srcRel, content string, req converter.ExportRequest) (string, string, error) {
	base := strings.TrimSuffix(filepath.Base(srcRel), filepath.Ext(srcRel))
	if base == "" {
		base = "score"
	}
	ext := map[string]string{
		"tymp":       ".tymp",
		"expanded":   ".expanded.tymp",
		"musicxml":   ".musicxml",
		"mid":        ".mid",
		"midi":       ".mid",
		"mscz":       ".mscz",
		"pdf":        ".pdf",
		"jianpu-pdf": "_jianpu.pdf",
		"jianpu-svg": "_jianpu.html",
		"wav":        ".wav",
		"mp3":        ".mp3",
		"svp":        ".svp",
	}[strings.ToLower(req.Format)]
	if ext == "" {
		return "", "", fmt.Errorf("unknown format: %s", req.Format)
	}
	outName := req.OutName
	if strings.TrimSpace(outName) == "" {
		outName = filepath.ToSlash(filepath.Join("opt", base+ext))
	}
	st := s.currentStore()
	dstAbs, err := st.SafeFilePath(outName)
	if err != nil {
		return "", "", err
	}
	outcome, err := s.Converter.ExportToFileEx(ctx, content, req, dstAbs)
	if err != nil {
		return "", outcome.Log, err
	}
	if outcome.IsZip && !strings.EqualFold(filepath.Ext(outName), ".zip") {
		outName = strings.TrimSuffix(outName, filepath.Ext(outName)) + ".zip"
	}
	return outName, outcome.Log, nil
}

func (s *Service) ExportTempBytes(ctx context.Context, content string, req converter.ExportRequest) ([]byte, string, string, error) {
	extMap := map[string]string{
		"tymp":       ".tymp",
		"expanded":   ".expanded.tymp",
		"musicxml":   ".musicxml",
		"mid":        ".mid",
		"midi":       ".mid",
		"mscz":       ".mscz",
		"pdf":        ".pdf",
		"jianpu-pdf": ".pdf",
		"jianpu-svg": ".html",
		"wav":        ".wav",
		"mp3":        ".mp3",
		"svp":        ".svp",
	}
	fmtKey := strings.ToLower(strings.TrimSpace(req.Format))
	ext, ok := extMap[fmtKey]
	if !ok {
		return nil, "", "", fmt.Errorf("unknown format: %s", req.Format)
	}
	tmpDir, err := os.MkdirTemp("", "tymp-dl-*")
	if err != nil {
		return nil, "", "", err
	}
	defer os.RemoveAll(tmpDir)
	dst := filepath.Join(tmpDir, "score"+ext)
	outcome, err := s.Converter.ExportToFileEx(ctx, content, req, dst)
	if err != nil {
		return nil, "", outcome.Log, err
	}
	readPath := outcome.ActualPath
	if readPath == "" {
		readPath = dst
	}
	b, err := os.ReadFile(readPath)
	if err != nil {
		return nil, "", outcome.Log, err
	}
	if outcome.IsZip {
		return b, "application/zip", outcome.Log, nil
	}
	ctype := "application/octet-stream"
	switch strings.ToLower(req.Format) {
	case "svp":
		ctype = "application/json; charset=utf-8"
	case "tymp", "expanded":
		ctype = "text/plain; charset=utf-8"
	case "musicxml":
		ctype = "application/vnd.recordare.musicxml+xml; charset=utf-8"
	case "pdf", "jianpu-pdf":
		ctype = "application/pdf"
	case "jianpu-svg":
		ctype = "text/html; charset=utf-8"
	case "mid", "midi":
		ctype = "audio/midi"
	case "wav":
		ctype = "audio/wav"
	case "mp3":
		ctype = "audio/mpeg"
	}
	return b, ctype, outcome.Log, nil
}

func (s *Service) SaveMetaChecked(rel string, meta *workspace.ProjectMeta, workspaceRoot string) error {
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return workspace.ErrPathEscape
		}
		return s.ExtFiles.SaveMeta(rel, meta)
	}
	st := s.currentStore()
	if strings.TrimSpace(workspaceRoot) != "" && !sameWorkspaceRoot(workspaceRoot, st.Root()) {
		return fmt.Errorf("%w: 元数据保存工作区不匹配", ErrWorkspaceMismatch)
	}
	return st.SaveMeta(rel, meta)
}

func (s *Service) LoadMeta(rel string) (*workspace.ProjectMeta, error) {
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return nil, workspace.ErrPathEscape
		}
		return s.ExtFiles.LoadMeta(rel)
	}
	return s.currentStore().LoadMeta(rel)
}

func (s *Service) SaveMeta(rel string, meta *workspace.ProjectMeta) error {
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return workspace.ErrPathEscape
		}
		return s.ExtFiles.SaveMeta(rel, meta)
	}
	return s.currentStore().SaveMeta(rel, meta)
}

func (s *Service) ListSnapshots(rel string) ([]workspace.SnapshotInfo, error) {
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return nil, workspace.ErrPathEscape
		}
		return s.ExtFiles.ListSnapshots(rel)
	}
	return s.currentStore().ListSnapshots(rel)
}

func (s *Service) ReadSnapshot(rel, snapID string) (string, error) {
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return "", workspace.ErrPathEscape
		}
		return s.ExtFiles.ReadSnapshot(rel, snapID)
	}
	return s.currentStore().ReadSnapshot(rel, snapID)
}

func (s *Service) RestoreSnapshot(ctx context.Context, rel, snapID string) (*FileReadResult, error) {
	if IsExternalHandle(rel) {
		if !s.Opts.IsDesktop || s.ExtFiles == nil {
			return nil, workspace.ErrPathEscape
		}
		if _, err := s.ExtFiles.RestoreSnapshot(rel, snapID); err != nil {
			return nil, err
		}
		return s.OpenScore(ctx, rel)
	}
	if _, err := s.currentStore().RestoreSnapshot(rel, snapID); err != nil {
		return nil, err
	}
	return s.OpenScore(ctx, rel)
}

// CurrentStore returns the active workspace store safely under lock.
func (s *Service) CurrentStore() *workspace.Store {
	return s.currentStore()
}

func (s *Service) DesktopStartAIChat(req ai.ChatRequest) (string, error) {
	if s.Opts.IsDesktop {
		req.HasValidElevationToken = true
		req.SessionID = "desktop"
	}
	return s.AI.StartChat(req)
}

func (s *Service) ElevateSession(sid, secret string, ttlMinutes int) (string, error) {
	return s.ElevateSessionFromIP("", sid, secret, ttlMinutes)
}

func (s *Service) ElevateSessionFromIP(ip, sid, secret string, ttlMinutes int) (string, error) {
	ttl := time.Duration(ttlMinutes) * time.Minute
	until, err := s.Auth.ElevateFromIP(ip, sid, secret, ttl)
	if err != nil {
		return "", err
	}
	return until.Format(time.RFC3339), nil
}

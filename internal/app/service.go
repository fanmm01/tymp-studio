package app

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/ai"
	"tymp-studio/internal/audio"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/engine"
	"tymp-studio/internal/jianpu"
	"tymp-studio/internal/sv2"
	"tymp-studio/internal/workspace"
)

type Options struct {
	WorkspaceDir      string
	CoreDir           string
	MuseScore4Path    string
	SoundFontPath     string
	Sv2BridgeDir      string
	AgyPath           string
	AllowAIFullAccess bool
	IsDesktop         bool
	AuthConfig        auth.Config
}

type Event struct {
	Topic string `json:"topic"` // ai | file_changed | job
	Data  any    `json:"data"`
}

type Service struct {
	Opts      Options
	Auth      *auth.Manager
	Store     *workspace.Store
	Engine    *engine.Engine
	SvpExp    *sv2.Exporter
	Sv2Bridge *sv2.BridgeClient
	Converter *converter.Pipeline
	Audio     *audio.Server
	AI        *ai.Orchestrator

	subMu sync.RWMutex
	subs  map[int]func(Event)
	subID int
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
	Path    string                 `json:"path"`
	Content string                 `json:"content"`
	SHA256  string                 `json:"sha256"`
	Meta    *workspace.ProjectMeta `json:"meta"`
	AST     json.RawMessage        `json:"ast"`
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
	authMgr, err := auth.NewManager(opts.AuthConfig)
	if err != nil {
		return nil, err
	}
	store, err := workspace.NewStore(opts.WorkspaceDir)
	if err != nil {
		return nil, err
	}
	eng := engine.New(opts.CoreDir)
	svpExp := sv2.NewExporter(eng)
	bridge := sv2.NewBridgeClient(opts.Sv2BridgeDir, svpExp)
	conv := converter.New(eng, svpExp, opts.MuseScore4Path)
	aud := audio.NewServer(opts.SoundFontPath)

	s := &Service{
		Opts:      opts,
		Auth:      authMgr,
		Store:     store,
		Engine:    eng,
		SvpExp:    svpExp,
		Sv2Bridge: bridge,
		Converter: conv,
		Audio:     aud,
		subs:      make(map[int]func(Event)),
	}
	s.AI = ai.NewOrchestrator(ai.Config{
		AgyPath:           opts.AgyPath,
		AllowAIFullAccess: opts.AllowAIFullAccess,
	}, store, eng, func(ev ai.StreamEvent) {
		s.Broadcast(Event{Topic: "ai", Data: ev})
		if ev.Type == "turn_applied" && ev.Turn != nil {
			s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{"path": ev.Turn.FilePath, "source": "ai"}})
		}
	})
	return s, nil
}

func (s *Service) Close() {
	if s.Engine != nil {
		s.Engine.Close()
	}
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

func (s *Service) GetSystemInfo() SystemInfo {
	mode := "web"
	if s.Opts.IsDesktop {
		mode = "desktop"
	}
	return SystemInfo{
		Version:           "1.0.0",
		Mode:              mode,
		WorkspaceRoot:     s.Store.Root(),
		AuthEnabled:       s.Auth.Enabled(),
		AllowAIFullAccess: s.Opts.AllowAIFullAccess,
		Capabilities:      s.Converter.Capabilities(),
		SoundFont:         s.Audio.Info(),
		AI:                s.AI.Status(),
		Sv2BridgeDir:      s.Sv2Bridge.Dir(),
	}
}

func (s *Service) ListFiles(dir string) ([]workspace.Entry, error) {
	return s.Store.ListFiles(dir)
}

func (s *Service) OpenScore(ctx context.Context, rel string) (*FileReadResult, error) {
	content, sha, err := s.Store.ReadFile(rel)
	if err != nil {
		return nil, err
	}
	meta, _ := s.Store.LoadMeta(rel)
	ast, err := s.Engine.ParseAST(ctx, content, false)
	if err != nil {
		ast = json.RawMessage(`{"version":1,"voices":[],"rows":[],"groups":[],"timeSegs":[],"chords":[],"marks":[],"directions":[],"diagnostics":[]}`)
	}
	return &FileReadResult{
		Path:    rel,
		Content: content,
		SHA256:  sha,
		Meta:    meta,
		AST:     ast,
	}, nil
}

func (s *Service) SaveScore(rel, content string, reason string) (string, error) {
	sha, err := s.Store.AtomicWrite(rel, content, true, reason)
	if err != nil {
		return "", err
	}
	s.Broadcast(Event{Topic: "file_changed", Data: map[string]string{"path": rel, "source": "save", "sha256": sha}})
	return sha, nil
}

func (s *Service) CreateScore(ctx context.Context, rel string, spec engine.NewScoreSpec) (*FileReadResult, error) {
	if !strings.HasSuffix(strings.ToLower(rel), ".tymp") && !strings.HasSuffix(strings.ToLower(rel), ".txt") {
		rel += ".tymp"
	}
	txt := engine.GenerateNewScore(spec)
	if _, err := s.Store.AtomicWrite(rel, txt, false, "new"); err != nil {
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
	dstAbs, err := s.Store.SafePath(outName)
	if err != nil {
		return "", "", err
	}
	logStr, err := s.Converter.ExportToFile(ctx, content, req, dstAbs)
	if err != nil {
		return "", logStr, err
	}
	return outName, logStr, nil
}

func (s *Service) ExportTempBytes(ctx context.Context, content string, req converter.ExportRequest) ([]byte, string, string, error) {
	if strings.EqualFold(req.Format, "svp") {
		b, logStr, err := s.SvpExp.ExportBytes(ctx, content, req.SvpOpts)
		return b, "application/json; charset=utf-8", logStr, err
	}
	tmpDir, err := os.MkdirTemp("", "tymp-dl-*")
	if err != nil {
		return nil, "", "", err
	}
	defer os.RemoveAll(tmpDir)
	ext := "." + strings.ToLower(req.Format)
	if req.Format == "expanded" {
		ext = ".expanded.tymp"
	} else if req.Format == "jianpu-pdf" {
		ext = ".pdf"
	} else if req.Format == "jianpu-svg" {
		ext = ".html"
	}
	dst := filepath.Join(tmpDir, "export"+ext)
	logStr, err := s.Converter.ExportToFile(ctx, content, req, dst)
	if err != nil {
		return nil, "", logStr, err
	}
	b, err := os.ReadFile(dst)
	if err != nil {
		return nil, "", logStr, err
	}
	ctype := "application/octet-stream"
	switch strings.ToLower(req.Format) {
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
	return b, ctype, logStr, nil
}

func (s *Service) LoadMeta(rel string) (*workspace.ProjectMeta, error) {
	return s.Store.LoadMeta(rel)
}

func (s *Service) SaveMeta(rel string, meta *workspace.ProjectMeta) error {
	return s.Store.SaveMeta(rel, meta)
}

func (s *Service) ListSnapshots(rel string) ([]workspace.SnapshotInfo, error) {
	return s.Store.ListSnapshots(rel)
}

func (s *Service) RestoreSnapshot(ctx context.Context, rel, snapID string) (*FileReadResult, error) {
	if _, err := s.Store.RestoreSnapshot(rel, snapID); err != nil {
		return nil, err
	}
	return s.OpenScore(ctx, rel)
}

func (s *Service) DesktopStartAIChat(req ai.ChatRequest) (string, error) {
	if s.Opts.IsDesktop {
		req.HasValidElevationToken = true
		req.SessionID = "desktop"
	}
	return s.AI.StartChat(req)
}

func (s *Service) ElevateSession(sid, secret string, ttlMinutes int) (string, error) {
	ttl := time.Duration(ttlMinutes) * time.Minute
	until, err := s.Auth.Elevate(sid, secret, ttl)
	if err != nil {
		return "", err
	}
	return until.Format(time.RFC3339), nil
}

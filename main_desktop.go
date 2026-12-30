//go:build !server

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/app"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/desktopwin"
	"tymp-studio/internal/server"
	"tymp-studio/internal/workspace"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	winoptions "github.com/wailsapp/wails/v2/pkg/options/windows"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type DesktopConfig struct {
	BaseURL string `json:"baseUrl"`
	Token   string `json:"token"`
}

type DesktopApp struct {
	ctx            context.Context
	svc            *app.Service
	unsub          func()
	ln             net.Listener
	srv            *http.Server
	token          string
	statePath      string
	winMu          sync.Mutex
	winState       desktopwin.WindowState
	closeMu        sync.Mutex
	dirty          bool
	dirtyFilePath  string
	closeSyncReady bool
	forceClose     bool
	initFileMu     sync.Mutex
	initialFile    string
}

func (d *DesktopApp) setDirtyState(dirty bool, filePath string) {
	d.closeMu.Lock()
	d.dirty = dirty
	d.dirtyFilePath = filePath
	d.closeSyncReady = true
	d.closeMu.Unlock()
}

func (d *DesktopApp) confirmClose() {
	d.closeMu.Lock()
	d.forceClose = true
	ctx := d.ctx
	d.closeMu.Unlock()
	if ctx != nil {
		go runtime.Quit(ctx)
	}
}

func (d *DesktopApp) startup(ctx context.Context) {
	d.ctx = ctx
	d.unsub = d.svc.Subscribe(func(ev app.Event) {
		runtime.EventsEmit(ctx, "tymp:"+ev.Topic, ev.Data)
	})
	d.ensureFitsCurrentScreen(ctx)
}

// ensureFitsCurrentScreen guards multi-monitor setups where Windows places the window
// on a secondary display smaller than the primary monitor queried before wails.Run.
func (d *DesktopApp) ensureFitsCurrentScreen(ctx context.Context) {
	if runtime.WindowIsMaximised(ctx) || runtime.WindowIsFullscreen(ctx) {
		return
	}
	screens, err := runtime.ScreenGetAll(ctx)
	if err != nil || len(screens) == 0 {
		return
	}
	var cur *runtime.Screen
	for i := range screens {
		if screens[i].IsCurrent {
			cur = &screens[i]
			break
		}
	}
	if cur == nil || cur.Size.Width <= 0 || cur.Size.Height <= 0 {
		return
	}
	safeW := cur.Size.Width
	safeH := cur.Size.Height - 48
	if safeH < 200 {
		safeH = cur.Size.Height
	}
	curW, curH := runtime.WindowGetSize(ctx)
	if curW <= safeW && curH <= safeH {
		return
	}
	adj := desktopwin.FitBoundsToWorkArea(
		desktopwin.WorkArea{Width: safeW, Height: safeH},
		&desktopwin.WindowState{Width: curW, Height: curH},
	)
	runtime.WindowSetMinSize(ctx, adj.MinWidth, adj.MinHeight)
	runtime.WindowSetSize(ctx, adj.Width, adj.Height)
	runtime.WindowCenter(ctx)
	d.winMu.Lock()
	d.winState.Width = adj.Width
	d.winState.Height = adj.Height
	d.winMu.Unlock()
}

func (d *DesktopApp) beforeClose(ctx context.Context) bool {
	d.closeMu.Lock()
	dirty := d.dirty
	dirtyPath := d.dirtyFilePath
	force := d.forceClose
	webReady := d.closeSyncReady
	d.closeMu.Unlock()

	if dirty && !force {
		if webReady {
			// Restore window if closed from taskbar while minimized so the user sees the exit warning dialog.
			runtime.WindowUnminimise(ctx)
			runtime.WindowShow(ctx)
			// Prevent immediate window close and ask the frontend to show the 3-button UnsavedGuardModal.
			runtime.EventsEmit(ctx, "tymp:request_close", map[string]any{
				"filePath": dirtyPath,
			})
			return true
		}
		choice, err := runtime.MessageDialog(ctx, runtime.MessageDialogOptions{
			Type:          runtime.QuestionDialog,
			Title:         "未保存的修改",
			Message:       "当前乐谱有尚未保存的编辑，确定放弃改动并退出 Tymp Studio 吗？",
			Buttons:       []string{"取消", "放弃并退出"},
			DefaultButton: "取消",
			CancelButton:  "取消",
		})
		if err != nil || choice != "放弃并退出" {
			return true
		}
	}

	isMin := runtime.WindowIsMinimised(ctx)
	isFull := runtime.WindowIsFullscreen(ctx)
	isMax := runtime.WindowIsMaximised(ctx)
	isNorm := runtime.WindowIsNormal(ctx)
	curW, curH := 0, 0
	if isNorm && !isMin && !isMax && !isFull {
		curW, curH = runtime.WindowGetSize(ctx)
	}
	d.winMu.Lock()
	next := desktopwin.NextStateOnClose(d.winState, isNorm, isMax, isMin, isFull, curW, curH)
	d.winState = next
	path := d.statePath
	d.winMu.Unlock()
	_ = desktopwin.SaveWindowState(path, next)
	return false
}

func (d *DesktopApp) shutdown(_ context.Context) {
	if d.unsub != nil {
		d.unsub()
	}
	if d.srv != nil {
		_ = d.srv.Close()
	}
	if d.svc != nil {
		d.svc.Close()
	}
}

func (d *DesktopApp) GetLocalBaseURL() string {
	if d.ln == nil {
		return ""
	}
	return "http://" + d.ln.Addr().String()
}

func (d *DesktopApp) GetLocalConfig() DesktopConfig {
	return DesktopConfig{
		BaseURL: d.GetLocalBaseURL(),
		Token:   d.token,
	}
}

func (d *DesktopApp) PickImportFile() (string, error) {
	return runtime.OpenFileDialog(d.ctx, runtime.OpenDialogOptions{
		Title: "导入乐谱文件",
		Filters: []runtime.FileFilter{
			{DisplayName: "乐谱与工程文件 (*.tymp;*.txt;*.svp;*.musicxml;*.xml;*.mxl;*.mid;*.midi;*.mscz;*.mscx)", Pattern: "*.tymp;*.txt;*.svp;*.musicxml;*.xml;*.mxl;*.mid;*.midi;*.mscz;*.mscx"},
			{DisplayName: "Synthesizer V 工程 (*.svp)", Pattern: "*.svp"},
			{DisplayName: "所有文件 (*.*)", Pattern: "*.*"},
		},
	})
}

// PickAndImportFile opens a native OS file dialog and reads/converts the file directly from disk
// in Go, completely bypassing WebView2 FormData(File) body truncation limitations.
func (d *DesktopApp) PickAndImportFile(parts string) (*app.ImportResult, error) {
	picked, err := d.PickImportFile()
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return nil, nil // user cancelled
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	return d.svc.ImportLocalFile(ctx, picked, "", parts)
}

// ImportLocalFilePath converts a previously picked local file path into the active workspace.
func (d *DesktopApp) ImportLocalFilePath(absPath, parts string) (*app.ImportResult, error) {
	if strings.TrimSpace(absPath) == "" {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	return d.svc.ImportLocalFile(ctx, absPath, "", parts)
}

// InspectSvpLocal inspects a local `.svp` file directly on disk and returns lightweight track/key metadata.
func (d *DesktopApp) InspectSvpLocal(absPath string) (*converter.SvpInspectResult, error) {
	if strings.TrimSpace(absPath) == "" {
		return nil, fmt.Errorf("未指定 .svp 文件路径")
	}
	return d.svc.InspectSvpLocal(absPath)
}

// ImportSvpLocal imports a local `.svp` file with explicit JSON options into the active workspace.
func (d *DesktopApp) ImportSvpLocal(absPath, optsJSON string) (*app.ImportResult, error) {
	if strings.TrimSpace(absPath) == "" {
		return nil, fmt.Errorf("未指定 .svp 文件路径")
	}
	var opts converter.SvpImportOptions
	if strings.TrimSpace(optsJSON) != "" {
		if err := json.Unmarshal([]byte(optsJSON), &opts); err != nil {
			return nil, fmt.Errorf("解析 SVP 导入选项失败: %w", err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	return d.svc.ImportSvpLocal(ctx, absPath, opts)
}

// PickWorkspaceDir opens a native folder picker and switches the active workspace root in place.
func (d *DesktopApp) PickWorkspaceDir() (string, error) {
	dir, err := runtime.OpenDirectoryDialog(d.ctx, runtime.OpenDialogOptions{
		Title:            "打开乐谱工作区文件夹",
		DefaultDirectory: d.svc.Store.Root(),
	})
	if err != nil {
		return "", err
	}
	if dir == "" {
		return "", nil
	}
	return d.svc.SwitchWorkspace(dir)
}

// PickOpenExternalTymp opens any local `.tymp`/`.txt` file outside the workspace for direct in-place editing.
func (d *DesktopApp) PickOpenExternalTymp() (*app.FileReadResult, error) {
	picked, err := runtime.OpenFileDialog(d.ctx, runtime.OpenDialogOptions{
		Title: "直接打开本地 .tymp 乐谱（原地编辑，不复制到工作区）",
		Filters: []runtime.FileFilter{
			{DisplayName: "Tymp 乐谱文件 (*.tymp;*.txt)", Pattern: "*.tymp;*.txt"},
		},
	})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return d.svc.OpenExternalFile(ctx, picked)
}

// PickSaveAsExternalTymp saves the current score (and optional ProjectMeta JSON) to any local `.tymp` path.
func (d *DesktopApp) PickSaveAsExternalTymp(defaultName, content, metaJSON string) (*app.FileReadResult, error) {
	if defaultName == "" {
		defaultName = "untitled.tymp"
	}
	dst, err := runtime.SaveFileDialog(d.ctx, runtime.SaveDialogOptions{
		Title:           "另存为本地 .tymp 乐谱",
		DefaultFilename: defaultName,
		Filters: []runtime.FileFilter{
			{DisplayName: "Tymp 乐谱文件 (*.tymp)", Pattern: "*.tymp"},
			{DisplayName: "文本乐谱 (*.txt)", Pattern: "*.txt"},
		},
	})
	if err != nil {
		return nil, err
	}
	if dst == "" {
		return nil, nil
	}
	var meta *workspace.ProjectMeta
	if trimmed := strings.TrimSpace(metaJSON); trimmed != "" && trimmed != "null" {
		var m workspace.ProjectMeta
		if json.Unmarshal([]byte(trimmed), &m) == nil {
			meta = &m
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return d.svc.SaveAsExternalFile(ctx, dst, content, meta)
}

// GetInitialExternalFile returns and consumes the positional `.tymp` file passed via CLI / OS file association.
func (d *DesktopApp) GetInitialExternalFile() (*app.FileReadResult, error) {
	d.initFileMu.Lock()
	target := d.initialFile
	d.initialFile = ""
	d.initFileMu.Unlock()
	if target == "" {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return d.svc.OpenExternalFile(ctx, target)
}

func (d *DesktopApp) SaveExportDialog(defaultName string) (string, error) {
	return runtime.SaveFileDialog(d.ctx, runtime.SaveDialogOptions{
		Title:           "导出文件",
		DefaultFilename: defaultName,
	})
}

// SaveExportFile exports directly via native save dialog on desktop.
func (d *DesktopApp) SaveExportFile(defaultName, reqJSON, content string) (string, error) {
	dst, err := d.SaveExportDialog(defaultName)
	if err != nil {
		return "", err
	}
	if dst == "" {
		return "", nil
	}
	var req converter.ExportRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	out, err := d.svc.Converter.ExportToFileEx(ctx, content, req, dst)
	if err != nil {
		return "", err
	}
	if out.ActualPath != "" {
		return out.ActualPath, nil
	}
	return dst, nil
}

func main() {
	f := parseFlags()
	if handled, code := runSharedCLI(f); handled {
		os.Exit(code)
	}
	if f.serveAddr != "" {
		os.Exit(runHTTPServer(f))
	}

	svc, err := app.NewService(app.Options{
		WorkspaceDir:       f.workspaceDir,
		CoreDir:            f.coreDir,
		MuseScore4Path:     f.ms4Path,
		SoundFontPath:      f.sfPath,
		Sv2BridgeDir:       f.sv2BridgeDir,
		AgyPath:            f.agyPath,
		SVSDir:             f.svsDir,
		SVSPython:          f.svsPython,
		WorkspaceStatePath: desktopwin.DefaultWorkspaceStatePath(),
		AllowAIFullAccess:  true,
		IsDesktop:          true,
	})
	if err != nil {
		desktopwin.ShowFatalError("Tymp Studio 启动失败", fmt.Sprintf("初始化本地桌面服务失败：\n%v\n\n工作区路径：%s", err, f.workspaceDir))
		log.Fatalf("init desktop service failed: %v", err)
	}

	var tb [24]byte
	_, _ = rand.Read(tb[:])
	desktopTok := hex.EncodeToString(tb[:])

	hs := server.New(svc, nil)
	hs.SetDesktopToken(desktopTok)
	defer hs.Close()

	// Real TCP loopback listener for all desktop API calls, 51MB SoundFont Range streaming,
	// large score responses, and local --mcp staging callbacks (avoids WebView2 AssetServer quirks).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		desktopwin.ShowFatalError("Tymp Studio 启动失败", fmt.Sprintf("无法绑定本地回环端口：\n%v", err))
		log.Fatalf("loopback listen failed: %v", err)
	}
	baseURL := fmt.Sprintf("http://%s", ln.Addr().String())
	svc.AI.SetStagingBaseURL(baseURL)
	localSrv := &http.Server{Handler: hs.Handler(), ReadHeaderTimeout: 15 * time.Second}
	go func() { _ = localSrv.Serve(ln) }()

	statePath := desktopwin.DefaultStatePath()
	savedWin := desktopwin.LoadWindowState(statePath)
	workArea, _ := desktopwin.PrimaryWorkArea()
	bounds := desktopwin.FitBoundsToWorkArea(workArea, savedWin)
	startState := options.Normal
	if bounds.Maximized {
		startState = options.Maximised
	}

	dapp := &DesktopApp{
		svc:         svc,
		ln:          ln,
		srv:         localSrv,
		token:       desktopTok,
		statePath:   statePath,
		initialFile: f.initialFile,
		winState: desktopwin.WindowState{
			Width:     bounds.Width,
			Height:    bounds.Height,
			Maximized: bounds.Maximized,
		},
	}
	hs.SetDesktopCloseHooks(dapp.setDirtyState, dapp.confirmClose)
	err = wails.Run(&options.App{
		Title:            "Tymp Studio — .tymp 现代化记谱工作站",
		Width:            bounds.Width,
		Height:           bounds.Height,
		MinWidth:         bounds.MinWidth,
		MinHeight:        bounds.MinHeight,
		WindowStartState: startState,
		BackgroundColour: &options.RGBA{R: 15, G: 17, B: 21, A: 255},
		AssetServer: &assetserver.Options{
			Assets:  frontendFS(),
			Handler: hs.Handler(),
		},
		Windows: &winoptions.Options{
			Theme:                winoptions.SystemDefault,
			IsZoomControlEnabled: true,
			WebviewUserDataPath:  desktopwin.ElevatedWebViewDataPath(),
		},
		OnStartup:     dapp.startup,
		OnBeforeClose: dapp.beforeClose,
		OnShutdown:    dapp.shutdown,
		Bind:          []any{dapp},
	})
	if err != nil {
		desktopwin.ShowFatalError("Tymp Studio 界面初始化失败", fmt.Sprintf("WebView2 窗口启动失败：\n%v", err))
		log.Fatal(err)
	}
}

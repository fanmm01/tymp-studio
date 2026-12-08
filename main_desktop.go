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
	"time"
	"tymp-studio/internal/app"
	"tymp-studio/internal/converter"
	"tymp-studio/internal/server"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type DesktopConfig struct {
	BaseURL string `json:"baseUrl"`
	Token   string `json:"token"`
}

type DesktopApp struct {
	ctx   context.Context
	svc   *app.Service
	unsub func()
	ln    net.Listener
	srv   *http.Server
	token string
}

func (d *DesktopApp) startup(ctx context.Context) {
	d.ctx = ctx
	d.unsub = d.svc.Subscribe(func(ev app.Event) {
		runtime.EventsEmit(ctx, "tymp:"+ev.Topic, ev.Data)
	})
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
			{DisplayName: "乐谱文件 (*.tymp;*.txt;*.musicxml;*.xml;*.mxl;*.mid;*.midi;*.mscz;*.mscx)", Pattern: "*.tymp;*.txt;*.musicxml;*.xml;*.mxl;*.mid;*.midi;*.mscz;*.mscx"},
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
		WorkspaceDir:      f.workspaceDir,
		CoreDir:           f.coreDir,
		MuseScore4Path:    f.ms4Path,
		SoundFontPath:     f.sfPath,
		Sv2BridgeDir:      f.sv2BridgeDir,
		AgyPath:           f.agyPath,
		AllowAIFullAccess: true,
		IsDesktop:         true,
	})
	if err != nil {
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
		log.Fatalf("loopback listen failed: %v", err)
	}
	baseURL := fmt.Sprintf("http://%s", ln.Addr().String())
	svc.AI.SetStagingBaseURL(baseURL)
	localSrv := &http.Server{Handler: hs.Handler(), ReadHeaderTimeout: 15 * time.Second}
	go func() { _ = localSrv.Serve(ln) }()

	dapp := &DesktopApp{svc: svc, ln: ln, srv: localSrv, token: desktopTok}
	err = wails.Run(&options.App{
		Title:            "Tymp Studio — .tymp 现代化记谱工作站",
		Width:            1440,
		Height:           900,
		MinWidth:         1120,
		MinHeight:        680,
		BackgroundColour: &options.RGBA{R: 15, G: 17, B: 21, A: 255},
		AssetServer: &assetserver.Options{
			Assets:  frontendFS(),
			Handler: hs.Handler(),
		},
		OnStartup:  dapp.startup,
		OnShutdown: dapp.shutdown,
		Bind:       []any{dapp},
	})
	if err != nil {
		log.Fatal(err)
	}
}

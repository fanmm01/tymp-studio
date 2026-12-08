//go:build !server

package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"tymp-studio/internal/app"
	"tymp-studio/internal/server"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type DesktopApp struct {
	ctx   context.Context
	svc   *app.Service
	unsub func()
	ln    net.Listener
	srv   *http.Server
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

func (d *DesktopApp) PickImportFile() (string, error) {
	return runtime.OpenFileDialog(d.ctx, runtime.OpenDialogOptions{
		Title: "导入乐谱文件",
		Filters: []runtime.FileFilter{
			{DisplayName: "乐谱文件 (*.tymp;*.txt;*.musicxml;*.mxl;*.mid;*.mscz)", Pattern: "*.tymp;*.txt;*.musicxml;*.xml;*.mxl;*.mid;*.midi;*.mscz;*.mscx"},
		},
	})
}

func (d *DesktopApp) SaveExportDialog(defaultName string) (string, error) {
	return runtime.SaveFileDialog(d.ctx, runtime.SaveDialogOptions{
		Title:           "导出文件",
		DefaultFilename: defaultName,
	})
}

func (d *DesktopApp) GetLocalBaseURL() string {
	if d.ln == nil {
		return ""
	}
	return "http://" + d.ln.Addr().String()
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

	hs := server.New(svc, nil)
	defer hs.Close()

	// Internal loopback listener strictly for SoundFont Range streaming, WS, and local --mcp proposals
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatalf("loopback listen failed: %v", err)
	}
	baseURL := fmt.Sprintf("http://%s", ln.Addr().String())
	svc.AI.SetStagingBaseURL(baseURL)
	localSrv := &http.Server{Handler: hs.Handler()}
	go func() { _ = localSrv.Serve(ln) }()

	dapp := &DesktopApp{svc: svc, ln: ln, srv: localSrv}
	err = wails.Run(&options.App{
		Title:     "Tymp Studio — .tymp 现代化记谱工作站",
		Width:     1440,
		Height:    900,
		MinWidth:  1120,
		MinHeight: 680,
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

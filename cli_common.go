package main

import (
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/mcp"
	"tymp-studio/internal/server"
)

type cliFlags struct {
	serveAddr         string
	workspaceDir      string
	coreDir           string
	ms4Path           string
	sfPath            string
	sv2BridgeDir      string
	agyPath           string
	svsDir            string
	svsPython         string
	password          string
	passwordHash      string
	apiToken          string
	aiInviteCode      string
	allowedOrigins    string
	secureCookie      bool
	unsafeNoAuth      bool
	disableRegister   bool
	allowAIFullAccess bool
	hashPass          string
	// MCP mode flags
	mcpMode     bool
	mcpPerm     string
	mcpTurnID   string
	stagingURL  string
	sv2AutoPush bool
	// Positional file argument (e.g. double-clicking or `tymp-studio.exe D:\songs\foo.tymp`)
	initialFile string
}

const defaultWebServeAddr = "127.0.0.1:27880"

func parseFlags() cliFlags {
	var f cliFlags
	flag.StringVar(&f.serveAddr, "serve", "", "Start Web workstation HTTP/WS server (default 127.0.0.1:27880; e.g. :27880 or 0.0.0.0:27880)")
	flag.StringVar(&f.workspaceDir, "workspace", "", "Workspace root directory for .tymp storage (auto-detects sample_workspace if empty)")
	flag.StringVar(&f.coreDir, "core", "", "Directory containing compiled C core binaries")
	flag.StringVar(&f.ms4Path, "musescore", "", "Path to MuseScore4 executable (auto-detected if empty)")
	flag.StringVar(&f.sfPath, "soundfont", "", "Path to SoundFont .sf2/.sf3 file (auto-detects MS Basic.sf3)")
	flag.StringVar(&f.sv2BridgeDir, "sv2-bridge", os.Getenv("SV2_BRIDGE_DIR"), "Path to sv2-realtime-bridge v2.0 runtime dir (e.g. ~/.sv2-bridge; auto-detected on desktop)")
	flag.StringVar(&f.agyPath, "agy", "", "Path to Antigravity agy CLI executable")
	flag.StringVar(&f.svsDir, "svs-dir", os.Getenv("TYMP_SVS_DIR"), "Data directory for OpenVPI DiffSinger voicebanks & cache")
	flag.StringVar(&f.svsPython, "svs-python", os.Getenv("TYMP_SVS_PYTHON"), "Python executable for DiffSinger ONNX SVS worker")
	flag.StringVar(&f.password, "password", os.Getenv("TYMP_PASSWORD"), "Web login password (or set TYMP_PASSWORD)")
	flag.StringVar(&f.passwordHash, "password-hash", os.Getenv("TYMP_PASSWORD_HASH"), "Pre-computed Argon2id password hash")
	flag.StringVar(&f.apiToken, "token", os.Getenv("TYMP_API_TOKEN"), "Static admin Bearer API token (or set TYMP_API_TOKEN)")
	flag.StringVar(&f.aiInviteCode, "ai-invite-code", os.Getenv("TYMP_AI_INVITE_CODE"), "Dedicated AI invite code for registered user accounts (separate from admin --token)")
	flag.StringVar(&f.allowedOrigins, "allowed-origins", "", "Comma-separated allowed WebSocket origins")
	flag.BoolVar(&f.secureCookie, "secure-cookie", false, "Set Secure flag on session cookie (enable behind HTTPS)")
	flag.BoolVar(&f.unsafeNoAuth, "unsafe-no-auth", false, "Explicitly allow unauthenticated non-loopback binding")
	flag.BoolVar(&f.disableRegister, "disable-register", false, "Disable public multi-user account registration (existing accounts can still log in)")
	flag.BoolVar(&f.allowAIFullAccess, "allow-ai-full-access", false, "Allow host-unrestricted AI permission tier (requires secondary password elevation)")
	flag.StringVar(&f.hashPass, "hash-password", "", "Print Argon2id hash for given password and exit")
	flag.BoolVar(&f.mcpMode, "mcp", false, "Run built-in stdio MCP server (used internally by agy)")
	flag.StringVar(&f.mcpPerm, "permission", "patch-review", "AI permission tier for --mcp mode")
	flag.StringVar(&f.mcpTurnID, "turn-id", "", "AI turn ID for --mcp mode")
	flag.StringVar(&f.stagingURL, "staging-url", "", "Internal staging URL for --mcp proposals")
	flag.BoolVar(&f.sv2AutoPush, "sv2-auto-push", false, "Allow autonomous SV2 bridge push inside --mcp")
	flag.Parse()
	if flag.NArg() > 0 {
		cand := strings.TrimSpace(flag.Arg(0))
		if cand != "" {
			ext := strings.ToLower(filepath.Ext(cand))
			if ext == ".tymp" || ext == ".txt" {
				if st, err := os.Stat(cand); err == nil && !st.IsDir() {
					if abs, err := filepath.Abs(cand); err == nil {
						f.initialFile = abs
					} else {
						f.initialFile = cand
					}
				}
			}
		}
	}
	if strings.TrimSpace(f.workspaceDir) == "" {
		f.workspaceDir = resolveDefaultWorkspace()
	}
	return f
}

// resolveDefaultWorkspace locates an existing sample_workspace relative to cwd or executable
// so double-clicking dist/tymp-studio.exe or build/bin/tymp-studio.exe opens real sample scores
// instead of silently creating an empty folder inside dist/.
func resolveDefaultWorkspace() string {
	var candidates []string
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(wd, "sample_workspace"),
			filepath.Join(wd, "..", "sample_workspace"),
			filepath.Join(wd, "..", "..", "sample_workspace"),
		)
	}
	if exe, err := os.Executable(); err == nil {
		ed := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(ed, "sample_workspace"),
			filepath.Join(ed, "..", "sample_workspace"),
			filepath.Join(ed, "..", "..", "sample_workspace"),
		)
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			if abs, err := filepath.Abs(c); err == nil {
				return abs
			}
			return c
		}
	}
	return "./sample_workspace"
}

func runSharedCLI(f cliFlags) (handled bool, code int) {
	if f.hashPass != "" {
		h, err := auth.HashPassword(f.hashPass)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return true, 1
		}
		fmt.Println(h)
		return true, 0
	}
	if f.mcpMode {
		err := mcp.RunStdio(mcp.ServerOptions{
			WorkspaceDir: f.workspaceDir,
			CoreDir:      f.coreDir,
			Permission:   f.mcpPerm,
			TurnID:       f.mcpTurnID,
			StagingURL:   f.stagingURL,
			Token:        os.Getenv("TYMP_MCP_TOKEN"),
			Sv2AutoPush:  f.sv2AutoPush,
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "tymp-mcp error:", err)
			return true, 1
		}
		return true, 0
	}
	return false, 0
}

func runHTTPServer(f cliFlags) int {
	addr := f.serveAddr
	if addr == "" {
		addr = defaultWebServeAddr
	}
	passHash := f.passwordHash
	if passHash == "" && f.password != "" {
		var err error
		passHash, err = auth.HashPassword(f.password)
		if err != nil {
			log.Fatalf("hash password failed: %v", err)
		}
	}
	tokHash := ""
	if f.apiToken != "" {
		tokHash = auth.HashToken(f.apiToken)
	}
	inviteHash := ""
	if f.aiInviteCode != "" {
		inviteHash = auth.HashToken(f.aiInviteCode)
	}
	authEnabled := passHash != "" || tokHash != ""
	var origins []string
	for _, o := range strings.Split(f.allowedOrigins, ",") {
		if t := strings.TrimSpace(o); t != "" {
			origins = append(origins, t)
		}
	}
	svc, err := app.NewService(app.Options{
		WorkspaceDir:      f.workspaceDir,
		CoreDir:           f.coreDir,
		MuseScore4Path:    f.ms4Path,
		SoundFontPath:     f.sfPath,
		Sv2BridgeDir:      f.sv2BridgeDir,
		AgyPath:           f.agyPath,
		SVSDir:            f.svsDir,
		SVSPython:         f.svsPython,
		AllowAIFullAccess: f.allowAIFullAccess,
		DisableRegister:   f.disableRegister,
		IsDesktop:         false,
		AuthConfig: auth.Config{
			Enabled:            authEnabled,
			PasswordHash:       passHash,
			APITokenSHA256:     tokHash,
			AIInviteCodeSHA256: inviteHash,
			AllowedOrigins:     origins,
			SecureCookie:       f.secureCookie,
			AllowAIFullAccess:  f.allowAIFullAccess,
			BindAddr:           addr,
			UnsafeNoAuth:       f.unsafeNoAuth,
		},
	})
	if err != nil {
		log.Fatalf("startup rejected: %v", err)
	}
	defer svc.Close()

	// Derive local loopback callback URL for --mcp proposals
	cbAddr := addr
	if strings.HasPrefix(cbAddr, ":") {
		cbAddr = "127.0.0.1" + cbAddr
	} else if strings.HasPrefix(cbAddr, "0.0.0.0:") {
		cbAddr = "127.0.0.1:" + strings.TrimPrefix(cbAddr, "0.0.0.0:")
	}
	svc.AI.SetStagingBaseURL("http://" + cbAddr)

	hs := server.New(svc, frontendFS())
	defer hs.Close()

	srv := &http.Server{
		Addr:              addr,
		Handler:           hs.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}
	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
		<-sig
		_ = srv.Close()
	}()

	info := svc.GetSystemInfo()
	log.Printf("Tymp Studio Web Workstation listening on http://%s", cbAddr)
	log.Printf("  workspace=%s  auth=%v  ai_full_access=%v  ms4=%v  sf=%v  agy=%v  svp_c99=%v",
		info.WorkspaceRoot, info.AuthEnabled, info.AllowAIFullAccess,
		info.Capabilities.HasMuseScore4, info.SoundFont.Found, info.AI.HasAgy, info.Capabilities.HasSvpC)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("http server error: %v", err)
	}
	return 0
}

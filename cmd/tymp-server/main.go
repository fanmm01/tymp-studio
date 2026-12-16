// tymp-server is the lightweight, long-term stable headless CLI backend for Tymp Studio.
// It has zero Wails/GUI dependencies and embeds no frontend assets by default, serving all
// mobile modes (Hybrid sync, Remote Direct, Offline on-demand pairing) over stable API v1.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"
	"tymp-studio/internal/mcp"
	"tymp-studio/internal/server"
)

const serverVersion = app.Version

var defaultMobileOrigins = []string{
	"https://localhost",
	"capacitor://localhost",
}

type fileConfig struct {
	Listen                 string `json:"listen"`
	Workspace              string `json:"workspace"`
	CoreDir                string `json:"coreDir"`
	WebDir                 string `json:"webDir"`
	ReleasesDir            string `json:"releasesDir"`
	MuseScore4Path         string `json:"musescore"`
	SoundFontPath          string `json:"soundfont"`
	Sv2BridgeDir           string `json:"sv2Bridge"`
	SVSDir                 string `json:"svsDir"`
	SVSPython              string `json:"svsPython"`
	AgyPath                string `json:"agy"`
	AgyPathAlias           string `json:"agyPath"` // backward-compatible alias for configs using agyPath
	DisableAI              *bool  `json:"disableAi"`
	DisableRegister        *bool  `json:"disableRegister"`
	AllowAIFullAccess      *bool  `json:"allowAiFullAccess"`
	Password               string `json:"password"`
	PasswordHash           string `json:"passwordHash"`
	Token                  string `json:"token"`
	AIInviteCode           string `json:"aiInviteCode"`
	AllowedOrigins         string `json:"allowedOrigins"`
	NoDefaultMobileOrigins *bool  `json:"noDefaultMobileOrigins"`
	SecureCookie           *bool  `json:"secureCookie"`
	UnsafeNoAuth           *bool  `json:"unsafeNoAuth"`
	TLSCert                string `json:"tlsCert"`
	TLSKey                 string `json:"tlsKey"`
	PublicURL              string `json:"publicUrl"`
	NodeName               string `json:"name"`
	PrintPair              *bool  `json:"printPair"`
}

type cliOptions struct {
	configPath             string
	listen                 string
	workspace              string
	coreDir                string
	webDir                 string
	releasesDir            string
	ms4Path                string
	sfPath                 string
	sv2BridgeDir           string
	svsDir                 string
	svsPython              string
	agyPath                string
	disableAI              bool
	disableRegister        bool
	allowAIFullAccess      bool
	password               string
	passwordHash           string
	apiToken               string
	aiInviteCode           string
	allowedOrigins         string
	noDefaultMobileOrigins bool
	secureCookie           bool
	unsafeNoAuth           bool
	tlsCert                string
	tlsKey                 string
	publicURL              string
	nodeName               string
	printPair              bool
	genToken               bool
	hashPassword           string
	showVersion            bool
	// Built-in stdio MCP child mode (invoked internally by host agy CLI)
	mcpMode     bool
	mcpPerm     string
	mcpTurnID   string
	stagingURL  string
	sv2AutoPush bool
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func loadJSONConfig(path string) (fileConfig, error) {
	var fc fileConfig
	b, err := os.ReadFile(path)
	if err != nil {
		return fc, err
	}
	if err := json.Unmarshal(b, &fc); err != nil {
		return fc, fmt.Errorf("parse config %s: %w", path, err)
	}
	return fc, nil
}

func applyFileConfig(opts *cliOptions, fc fileConfig, setFlags map[string]bool) {
	setStr := func(flagName string, dst *string, val string) {
		if !setFlags[flagName] && strings.TrimSpace(val) != "" {
			*dst = strings.TrimSpace(val)
		}
	}
	setBool := func(flagName string, dst *bool, val *bool) {
		if !setFlags[flagName] && val != nil {
			*dst = *val
		}
	}
	setStr("listen", &opts.listen, fc.Listen)
	setStr("workspace", &opts.workspace, fc.Workspace)
	setStr("core", &opts.coreDir, fc.CoreDir)
	setStr("web-dir", &opts.webDir, fc.WebDir)
	setStr("releases-dir", &opts.releasesDir, fc.ReleasesDir)
	setStr("musescore", &opts.ms4Path, fc.MuseScore4Path)
	setStr("soundfont", &opts.sfPath, fc.SoundFontPath)
	setStr("sv2-bridge", &opts.sv2BridgeDir, fc.Sv2BridgeDir)
	setStr("svs-dir", &opts.svsDir, fc.SVSDir)
	setStr("svs-python", &opts.svsPython, fc.SVSPython)
	agyCfg := strings.TrimSpace(fc.AgyPath)
	if agyCfg == "" {
		agyCfg = strings.TrimSpace(fc.AgyPathAlias)
	}
	setStr("agy", &opts.agyPath, agyCfg)
	setStr("password", &opts.password, fc.Password)
	setStr("password-hash", &opts.passwordHash, fc.PasswordHash)
	setStr("token", &opts.apiToken, fc.Token)
	setStr("ai-invite-code", &opts.aiInviteCode, fc.AIInviteCode)
	setStr("allowed-origins", &opts.allowedOrigins, fc.AllowedOrigins)
	setStr("tls-cert", &opts.tlsCert, fc.TLSCert)
	setStr("tls-key", &opts.tlsKey, fc.TLSKey)
	setStr("public-url", &opts.publicURL, fc.PublicURL)
	setStr("name", &opts.nodeName, fc.NodeName)
	setBool("disable-ai", &opts.disableAI, fc.DisableAI)
	setBool("disable-register", &opts.disableRegister, fc.DisableRegister)
	setBool("allow-ai-full-access", &opts.allowAIFullAccess, fc.AllowAIFullAccess)
	setBool("no-default-mobile-origins", &opts.noDefaultMobileOrigins, fc.NoDefaultMobileOrigins)
	setBool("secure-cookie", &opts.secureCookie, fc.SecureCookie)
	setBool("unsafe-no-auth", &opts.unsafeNoAuth, fc.UnsafeNoAuth)
	setBool("print-pair", &opts.printPair, fc.PrintPair)
}

const defaultListenAddr = "0.0.0.0:27865"

func parseOptions(args []string) (cliOptions, error) {
	fs := flag.NewFlagSet("tymp-server", flag.ContinueOnError)
	var o cliOptions
	fs.StringVar(&o.configPath, "config", os.Getenv("TYMP_CONFIG"), "Optional JSON config file (CLI flags override config values)")
	fs.StringVar(&o.listen, "listen", envOr("TYMP_LISTEN", defaultListenAddr), "Listen address (default 0.0.0.0:27865; e.g. 127.0.0.1:27865, :27865)")
	fs.StringVar(&o.workspace, "workspace", os.Getenv("TYMP_WORKSPACE"), "Workspace root directory for .tymp files")
	fs.StringVar(&o.coreDir, "core", os.Getenv("TYMP_CORE_DIR"), "Optional C99 core directory (pass 'none' for pure zero-core sync mode)")
	fs.StringVar(&o.webDir, "web-dir", os.Getenv("TYMP_WEB_DIR"), "Optional external static Web/PWA folder to serve (empty = pure headless API)")
	fs.StringVar(&o.releasesDir, "releases-dir", os.Getenv("TYMP_RELEASES_DIR"), "Optional directory hosting latest.json + APK/client release binaries for /api/v1/releases/*")
	fs.StringVar(&o.ms4Path, "musescore", "", "Optional MuseScore 4 executable path")
	fs.StringVar(&o.sfPath, "soundfont", "", "Optional SoundFont .sf2/.sf3 file path")
	fs.StringVar(&o.sv2BridgeDir, "sv2-bridge", "", "Optional sv2-realtime-bridge v2.0 directory")
	fs.StringVar(&o.svsDir, "svs-dir", os.Getenv("TYMP_SVS_DIR"), "Optional directory for DiffSinger SVS voicebanks and phrase cache")
	fs.StringVar(&o.svsPython, "svs-python", os.Getenv("TYMP_SVS_PYTHON"), "Optional Python interpreter path for svs_worker/tymp_svs_worker.py")
	fs.StringVar(&o.agyPath, "agy", os.Getenv("TYMP_AGY_PATH"), "Optional Antigravity agy CLI path (or TYMP_AGY_PATH)")
	fs.BoolVar(&o.disableAI, "disable-ai", false, "Explicitly disable AI proxy even if agy CLI is installed on this host")
	fs.BoolVar(&o.disableRegister, "disable-register", false, "Disable public multi-user account registration (existing accounts can still log in)")
	fs.BoolVar(&o.allowAIFullAccess, "allow-ai-full-access", false, "Allow Tier 4 host-unrestricted AI (requires auth + secondary password elevation)")
	fs.StringVar(&o.password, "password", os.Getenv("TYMP_PASSWORD"), "Login password (prefer --password-hash or TYMP_PASSWORD_HASH)")
	fs.StringVar(&o.passwordHash, "password-hash", os.Getenv("TYMP_PASSWORD_HASH"), "Pre-computed Argon2id password hash")
	fs.StringVar(&o.apiToken, "token", os.Getenv("TYMP_API_TOKEN"), "Static admin Bearer API token")
	fs.StringVar(&o.aiInviteCode, "ai-invite-code", os.Getenv("TYMP_AI_INVITE_CODE"), "Dedicated AI unlock invite code for regular accounts (separate from admin --token)")
	fs.StringVar(&o.allowedOrigins, "allowed-origins", os.Getenv("TYMP_ALLOWED_ORIGINS"), "Extra comma-separated CORS/WS origins (merged with mobile Capacitor origins)")
	fs.BoolVar(&o.noDefaultMobileOrigins, "no-default-mobile-origins", false, "Do not auto-allow https://localhost and capacitor://localhost")
	fs.BoolVar(&o.secureCookie, "secure-cookie", false, "Set Secure flag on session cookies (auto-enabled with --tls-cert)")
	fs.BoolVar(&o.unsafeNoAuth, "unsafe-no-auth", false, "Explicitly allow unauthenticated non-loopback bind (forbidden with --allow-ai-full-access)")
	fs.StringVar(&o.tlsCert, "tls-cert", "", "Optional TLS certificate PEM file for direct HTTPS")
	fs.StringVar(&o.tlsKey, "tls-key", "", "Optional TLS private key PEM file for direct HTTPS")
	fs.StringVar(&o.publicURL, "public-url", os.Getenv("TYMP_PUBLIC_URL"), "External base URL for --print-pair (e.g. https://music.example.com)")
	fs.StringVar(&o.nodeName, "name", os.Getenv("TYMP_NODE_NAME"), "Display node label for --print-pair (defaults to hostname)")
	fs.BoolVar(&o.printPair, "print-pair", false, "Print tymp://pair?... connection string(s) on startup")
	fs.BoolVar(&o.genToken, "gen-token", false, "Generate a 256-bit random Bearer token and exit")
	fs.StringVar(&o.hashPassword, "hash-password", "", "Print Argon2id hash for given password and exit")
	fs.BoolVar(&o.showVersion, "version", false, "Print server & API protocol version and exit")
	// Internal MCP mode (reused seamlessly when host agy calls tymp-server --mcp)
	fs.BoolVar(&o.mcpMode, "mcp", false, "Run built-in stdio MCP server (used internally by agy)")
	fs.StringVar(&o.mcpPerm, "permission", "patch-review", "AI permission tier for --mcp mode")
	fs.StringVar(&o.mcpTurnID, "turn-id", "", "AI turn ID for --mcp mode")
	fs.StringVar(&o.stagingURL, "staging-url", "", "Internal staging URL for --mcp proposals")
	fs.BoolVar(&o.sv2AutoPush, "sv2-auto-push", false, "Allow autonomous SV2 bridge push inside --mcp")

	if err := fs.Parse(args); err != nil {
		return o, err
	}
	setFlags := make(map[string]bool)
	fs.Visit(func(fl *flag.Flag) {
		setFlags[fl.Name] = true
	})

	if strings.TrimSpace(o.configPath) != "" {
		fc, err := loadJSONConfig(o.configPath)
		if err != nil {
			return o, err
		}
		applyFileConfig(&o, fc, setFlags)
	}
	if strings.TrimSpace(o.workspace) == "" {
		o.workspace = resolveDefaultWorkspace()
	}
	if strings.TrimSpace(o.nodeName) == "" {
		if hn, err := os.Hostname(); err == nil && strings.TrimSpace(hn) != "" {
			o.nodeName = hn
		} else {
			o.nodeName = "Tymp Server"
		}
	}
	if (o.tlsCert != "") != (o.tlsKey != "") {
		return o, fmt.Errorf("--tls-cert and --tls-key must both be provided together")
	}
	if o.tlsCert != "" {
		o.secureCookie = true
	}
	return o, nil
}

func resolveDefaultWorkspace() string {
	var candidates []string
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(wd, "workspace"),
			filepath.Join(wd, "sample_workspace"),
			filepath.Join(wd, "..", "sample_workspace"),
		)
	}
	if exe, err := os.Executable(); err == nil {
		ed := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(ed, "workspace"),
			filepath.Join(ed, "sample_workspace"),
			filepath.Join(ed, "..", "sample_workspace"),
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
	return "./workspace"
}

func mergeAllowedOrigins(extraCSV string, includeMobileDefaults bool) []string {
	seen := make(map[string]bool)
	out := make([]string, 0, 4)
	add := func(raw string) {
		t := strings.TrimRight(strings.TrimSpace(raw), "/")
		if t == "" {
			return
		}
		key := strings.ToLower(t)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, t)
	}
	if includeMobileDefaults {
		for _, o := range defaultMobileOrigins {
			add(o)
		}
	}
	for _, part := range strings.Split(extraCSV, ",") {
		add(part)
	}
	return out
}

func buildPairingURI(baseURL, name, staticToken string) string {
	u := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	q := url.Values{}
	q.Set("url", u)
	if strings.TrimSpace(name) != "" {
		q.Set("name", strings.TrimSpace(name))
	}
	if strings.TrimSpace(staticToken) != "" {
		q.Set("token", strings.TrimSpace(staticToken))
	}
	return "tymp://pair?" + q.Encode()
}

func detectCandidateURLs(listenAddr string, useTLS bool) []string {
	scheme := "http"
	if useTLS {
		scheme = "https"
	}
	host, port, err := net.SplitHostPort(listenAddr)
	if err != nil {
		return []string{scheme + "://" + listenAddr}
	}
	if host != "" && host != "0.0.0.0" && host != "::" {
		if strings.Contains(host, ":") {
			return []string{fmt.Sprintf("%s://[%s]:%s", scheme, host, port)}
		}
		return []string{fmt.Sprintf("%s://%s:%s", scheme, host, port)}
	}
	var urls []string
	if ifaces, err := net.Interfaces(); err == nil {
		for _, ifc := range ifaces {
			if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
				continue
			}
			addrs, err := ifc.Addrs()
			if err != nil {
				continue
			}
			for _, a := range addrs {
				var ip net.IP
				switch v := a.(type) {
				case *net.IPNet:
					ip = v.IP
				case *net.IPAddr:
					ip = v.IP
				}
				ip4 := ip.To4()
				if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() {
					continue
				}
				urls = append(urls, fmt.Sprintf("%s://%s:%s", scheme, ip4.String(), port))
			}
		}
	}
	if len(urls) == 0 {
		urls = append(urls, fmt.Sprintf("%s://127.0.0.1:%s", scheme, port))
	}
	return urls
}

func generateRandomToken() (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return "tymp_" + hex.EncodeToString(b[:]), nil
}

func yn(v bool) string {
	if v {
		return "ON"
	}
	return "off"
}

func main() {
	opts, err := parseOptions(os.Args[1:])
	if err != nil {
		if err == flag.ErrHelp {
			os.Exit(0)
		}
		fmt.Fprintln(os.Stderr, "tymp-server:", err)
		os.Exit(2)
	}
	if opts.showVersion {
		fmt.Printf("tymp-server v%s (api/v%d, %s, %s/%s)\n",
			serverVersion, server.APIVersion, runtime.Version(), runtime.GOOS, runtime.GOARCH)
		return
	}
	if opts.genToken {
		tok, err := generateRandomToken()
		if err != nil {
			log.Fatalf("generate token failed: %v", err)
		}
		fmt.Println(tok)
		return
	}
	if opts.hashPassword != "" {
		h, err := auth.HashPassword(opts.hashPassword)
		if err != nil {
			log.Fatalf("hash password failed: %v", err)
		}
		fmt.Println(h)
		return
	}
	if opts.mcpMode {
		err := mcp.RunStdio(mcp.ServerOptions{
			WorkspaceDir: opts.workspace,
			CoreDir:      opts.coreDir,
			Permission:   opts.mcpPerm,
			TurnID:       opts.mcpTurnID,
			StagingURL:   opts.stagingURL,
			Token:        os.Getenv("TYMP_MCP_TOKEN"),
			Sv2AutoPush:  opts.sv2AutoPush,
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "tymp-server --mcp error:", err)
			os.Exit(1)
		}
		return
	}

	passHash := opts.passwordHash
	if passHash == "" && opts.password != "" {
		var herr error
		passHash, herr = auth.HashPassword(opts.password)
		if herr != nil {
			log.Fatalf("hash password failed: %v", herr)
		}
	}
	tokHash := ""
	if opts.apiToken != "" {
		tokHash = auth.HashToken(opts.apiToken)
	}
	inviteHash := ""
	if opts.aiInviteCode != "" {
		inviteHash = auth.HashToken(opts.aiInviteCode)
	}
	authEnabled := passHash != "" || tokHash != ""
	origins := mergeAllowedOrigins(opts.allowedOrigins, !opts.noDefaultMobileOrigins)

	var staticFS fs.FS
	modeLabel := "headless API-only"
	if strings.TrimSpace(opts.webDir) != "" {
		absWeb, err := filepath.Abs(opts.webDir)
		if err != nil {
			log.Fatalf("invalid --web-dir: %v", err)
		}
		st, err := os.Stat(absWeb)
		if err != nil || !st.IsDir() {
			log.Fatalf("--web-dir does not exist or is not a directory: %s", absWeb)
		}
		staticFS = os.DirFS(absWeb)
		modeLabel = "API + external web-dir (" + absWeb + ")"
	}

	svc, err := app.NewService(app.Options{
		WorkspaceDir:      opts.workspace,
		CoreDir:           opts.coreDir,
		MuseScore4Path:    opts.ms4Path,
		SoundFontPath:     opts.sfPath,
		Sv2BridgeDir:      opts.sv2BridgeDir,
		SVSDir:            opts.svsDir,
		SVSPython:         opts.svsPython,
		AgyPath:           opts.agyPath,
		DisableAI:         opts.disableAI,
		DisableRegister:   opts.disableRegister,
		AllowAIFullAccess: opts.allowAIFullAccess,
		IsDesktop:         false,
		AuthConfig: auth.Config{
			Enabled:            authEnabled,
			PasswordHash:       passHash,
			APITokenSHA256:     tokHash,
			AIInviteCodeSHA256: inviteHash,
			AllowedOrigins:     origins,
			SecureCookie:       opts.secureCookie,
			AllowAIFullAccess:  opts.allowAIFullAccess && !opts.disableAI,
			BindAddr:           opts.listen,
			UnsafeNoAuth:       opts.unsafeNoAuth,
		},
	})
	if err != nil {
		log.Fatalf("startup rejected: %v", err)
	}
	defer svc.Close()

	hs := server.New(svc, staticFS)
	defer hs.Close()
	if strings.TrimSpace(opts.publicURL) != "" {
		hs.SetPublicBaseURL(opts.publicURL)
	}
	if strings.TrimSpace(opts.releasesDir) != "" {
		if absRel, rerr := filepath.Abs(opts.releasesDir); rerr == nil {
			hs.SetReleasesDir(absRel)
			log.Printf("[tymp-server] hosted release mirror enabled: %s (/api/v1/releases/latest)", absRel)
		} else {
			log.Printf("[tymp-server] WARNING: invalid --releases-dir %q: %v", opts.releasesDir, rerr)
		}
	}

	// When TLS is enabled on the main listener, spin up a private loopback HTTP listener
	// strictly for internal `tymp-server --mcp` proposal callbacks (guarded by InternalToken).
	var internalSrv *http.Server
	if opts.tlsCert != "" {
		iln, ierr := net.Listen("tcp", "127.0.0.1:0")
		if ierr != nil {
			log.Fatalf("internal loopback listen failed: %v", ierr)
		}
		svc.AI.SetStagingBaseURL("http://" + iln.Addr().String())
		internalSrv = &http.Server{Handler: hs.Handler(), ReadHeaderTimeout: 10 * time.Second}
		go func() { _ = internalSrv.Serve(iln) }()
		defer func() { _ = internalSrv.Close() }()
	} else {
		cbAddr := opts.listen
		if strings.HasPrefix(cbAddr, ":") {
			cbAddr = "127.0.0.1" + cbAddr
		} else if strings.HasPrefix(cbAddr, "0.0.0.0:") {
			cbAddr = "127.0.0.1:" + strings.TrimPrefix(cbAddr, "0.0.0.0:")
		} else if strings.HasPrefix(cbAddr, "[::]:") {
			cbAddr = "127.0.0.1:" + strings.TrimPrefix(cbAddr, "[::]:")
		}
		svc.AI.SetStagingBaseURL("http://" + cbAddr)
	}

	srv := &http.Server{
		Addr:              opts.listen,
		Handler:           hs.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ln, err := net.Listen("tcp", opts.listen)
	if err != nil {
		log.Fatalf("listen %s failed: %v", opts.listen, err)
	}

	info := svc.GetSystemInfo()
	scheme := "http"
	if opts.tlsCert != "" {
		scheme = "https"
	}
	log.Printf("tymp-server v%s (API v%d stable) started", serverVersion, server.APIVersion)
	log.Printf("  mode      : %s", modeLabel)
	log.Printf("  listen    : %s://%s", scheme, ln.Addr().String())
	log.Printf("  workspace : %s", info.WorkspaceRoot)
	log.Printf("  auth      : enabled=%v (password=%v, token=%v, fullAiAccess=%v)",
		authEnabled, passHash != "", tokHash != "", info.AllowAIFullAccess)
	log.Printf("  origins   : %s", strings.Join(origins, ", "))
	aiLabel := yn(info.AI.HasAgy)
	if opts.disableAI {
		aiLabel = "disabled (--disable-ai)"
	}
	log.Printf("  host caps : core=%s svpC=%s ms4=%s sf=%s agy=%s sv2=%s",
		yn(svc.Engine.HasCore()),
		yn(info.Capabilities.HasSvpC),
		yn(info.Capabilities.HasMuseScore4),
		yn(info.SoundFont.Found),
		aiLabel,
		yn(info.Sv2BridgeDir != ""),
	)
	if opts.printPair {
		var targets []string
		if strings.TrimSpace(opts.publicURL) != "" {
			targets = []string{strings.TrimSpace(opts.publicURL)}
		} else {
			targets = detectCandidateURLs(ln.Addr().String(), opts.tlsCert != "")
		}
		fmt.Println("--- Mobile Pairing URI (paste into Tymp Studio -> Server Pairing) ---")
		for _, u := range targets {
			fmt.Println(" ", buildPairingURI(u, opts.nodeName, opts.apiToken))
		}
		if opts.apiToken == "" && passHash != "" {
			fmt.Println("  (Password auth active: password is NOT embedded in URI; enter it inside the app.)")
		}
		if opts.tlsCert == "" && !strings.HasPrefix(strings.ToLower(targets[0]), "https://") {
			fmt.Println("  (Note: Release Android APK enforces HTTPS except whitelisted default host 154.8.155.71; use Caddy/Tailscale or --tls-cert/--tls-key for other public hosts.)")
		}
		fmt.Println("---------------------------------------------------------------------")
	}

	errCh := make(chan error, 1)
	go func() {
		if opts.tlsCert != "" {
			errCh <- srv.ServeTLS(ln, opts.tlsCert, opts.tlsKey)
		} else {
			errCh <- srv.Serve(ln)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	select {
	case sig := <-sigCh:
		log.Printf("received %s, shutting down gracefully...", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	case serr := <-errCh:
		if serr != nil && serr != http.ErrServerClosed {
			log.Fatalf("server error: %v", serr)
		}
	}
}

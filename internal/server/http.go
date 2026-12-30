package server

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"tymp-studio/internal/app"
	"tymp-studio/internal/auth"

	"github.com/gorilla/websocket"
)

// APIVersion identifies the long-term stable HTTP/WebSocket protocol served under /api/v1/.
// Changes within v1 are strictly additive and backward-compatible across desktop/mobile client releases.
const APIVersion = 1

type HTTPServer struct {
	svc            *app.Service
	staticFS       fs.FS
	mux            *http.ServeMux
	upgrader       websocket.Upgrader
	wsMu           sync.Mutex
	wsClients      map[*wsConn]struct{}
	unsubEvent     func()
	desktopToken   string
	releasesDir    string
	publicBaseURL  string
	onDesktopDirty func(dirty bool, filePath string)
	onDesktopClose func()
}

// SetDesktopToken enables strict Origin CORS + per-session token verification
// for the desktop mode internal 127.0.0.1 loopback server.
func (s *HTTPServer) SetDesktopToken(tok string) {
	s.desktopToken = tok
}

// SetDesktopCloseHooks wires the Wails desktop unsaved-exit confirmation endpoints
// (`/api/v1/desktop/dirty` and `/api/v1/desktop/confirm-close`).
func (s *HTTPServer) SetDesktopCloseHooks(onDirty func(dirty bool, filePath string), onClose func()) {
	s.onDesktopDirty = onDirty
	s.onDesktopClose = onClose
}

type wsConn struct {
	c      *websocket.Conn
	sessID string
	owner  string // empty for admin/local, normalized username for RoleUser
	mu     sync.Mutex
}

func (w *wsConn) sendJSON(v any) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = w.c.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return w.c.WriteJSON(v)
}

func New(svc *app.Service, staticFS fs.FS) *HTTPServer {
	s := &HTTPServer{
		svc:       svc,
		staticFS:  staticFS,
		mux:       http.NewServeMux(),
		wsClients: make(map[*wsConn]struct{}),
	}
	s.upgrader = websocket.Upgrader{
		ReadBufferSize:  4096,
		WriteBufferSize: 16384,
		CheckOrigin: func(r *http.Request) bool {
			return svc.Auth.CheckOrigin(r)
		},
	}
	s.unsubEvent = svc.Subscribe(func(ev app.Event) {
		s.broadcastWS(ev)
	})
	s.routes()
	return s
}

func (s *HTTPServer) Close() {
	if s.unsubEvent != nil {
		s.unsubEvent()
	}
}

func isAllowedDesktopOrigin(origin string) bool {
	if origin == "" {
		return false
	}
	low := strings.ToLower(strings.TrimRight(origin, "/"))
	return low == "http://wails.localhost" ||
		low == "https://wails.localhost" ||
		low == "wails://wails" ||
		strings.HasPrefix(low, "http://wails.localhost:") ||
		strings.HasPrefix(low, "http://127.0.0.1:") ||
		strings.HasPrefix(low, "http://localhost:")
}

func isAllowedDesktopHost(host string) bool {
	if host == "" {
		return true
	}
	h := host
	if sh, _, err := net.SplitHostPort(host); err == nil {
		h = sh
	}
	h = strings.Trim(strings.ToLower(strings.TrimSpace(h)), "[]")
	return h == "wails.localhost" || auth.IsLoopbackAddr(h)
}

func auditSessionLabel(sess *auth.Session) string {
	if sess == nil {
		return ""
	}
	fp := auth.SessionFingerprint(sess.ID)
	if sess.Username != "" {
		return sess.Role + ":" + sess.Username + ":" + fp
	}
	return sess.Role + ":" + fp
}

func (s *HTTPServer) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		if strings.HasPrefix(r.URL.Path, "/api/v1/") {
			w.Header().Set("X-Tymp-API-Version", fmt.Sprintf("%d", APIVersion))
		}
		if s.desktopToken != "" {
			if orig := r.Header.Get("Origin"); isAllowedDesktopOrigin(orig) {
				w.Header().Set("Access-Control-Allow-Origin", orig)
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, If-Match, If-None-Match, X-Tymp-Desktop-Token, X-Filename, X-Parts, X-Target-Path, X-Svp-Options, Range")
				w.Header().Set("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag, X-Tymp-SVS-Cache, X-Tymp-SVS-Singer")
				w.Header().Set("Access-Control-Allow-Credentials", "true")
				w.Header().Set("Vary", "Origin")
			}
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			// Unconditionally require desktop token & loopback Host on ALL /api/ requests
			// (exempt /internal/* which validates its own per-turn MCP token + loopback peer).
			if strings.HasPrefix(r.URL.Path, "/api/") {
				if !isAllowedDesktopHost(r.Host) {
					writeErr(w, http.StatusForbidden, errors.New("non-loopback host rejected"))
					return
				}
				gotHdr := r.Header.Get("X-Tymp-Desktop-Token")
				gotQry := r.URL.Query().Get("dtok")
				okHdr := len(gotHdr) == len(s.desktopToken) && subtle.ConstantTimeCompare([]byte(gotHdr), []byte(s.desktopToken)) == 1
				okQry := len(gotQry) == len(s.desktopToken) && subtle.ConstantTimeCompare([]byte(gotQry), []byte(s.desktopToken)) == 1
				if !okHdr && !okQry {
					writeErr(w, http.StatusForbidden, errors.New("missing or invalid desktop loopback token"))
					return
				}
			}
		} else if orig := r.Header.Get("Origin"); orig != "" && len(s.svc.Auth.AllowedOrigins()) > 0 {
			if s.svc.Auth.CheckOrigin(r) {
				w.Header().Set("Access-Control-Allow-Origin", orig)
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, If-Match, If-None-Match, X-Filename, X-Parts, X-Target-Path, X-Svp-Options, Range")
				w.Header().Set("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag, X-Tymp-SVS-Cache, X-Tymp-SVS-Singer")
				w.Header().Set("Access-Control-Allow-Credentials", "true")
				w.Header().Set("Vary", "Origin")
			}
			if r.Method == http.MethodOptions {
				if s.svc.Auth.CheckOrigin(r) {
					w.WriteHeader(http.StatusNoContent)
				} else {
					w.WriteHeader(http.StatusForbidden)
				}
				return
			}
		}
		s.mux.ServeHTTP(w, r)
	})
}

func (s *HTTPServer) broadcastWS(ev app.Event) {
	s.wsMu.Lock()
	list := make([]*wsConn, 0, len(s.wsClients))
	for c := range s.wsClients {
		list = append(list, c)
	}
	s.wsMu.Unlock()
	for _, c := range list {
		// Strict per-account event isolation: users only receive their own workspace/AI events.
		if c.owner != ev.Owner {
			continue
		}
		// Disconnect/skip WebSocket clients whose session was logged out or expired.
		if !s.svc.Auth.IsSessionActive(c.sessID) {
			s.wsMu.Lock()
			delete(s.wsClients, c)
			s.wsMu.Unlock()
			_ = c.c.Close()
			continue
		}
		if ev.Topic == "ai" && !s.svc.Auth.SessionHasAI(c.sessID) {
			continue
		}
		if err := c.sendJSON(ev); err != nil {
			s.wsMu.Lock()
			delete(s.wsClients, c)
			s.wsMu.Unlock()
			_ = c.c.Close()
		}
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": err.Error()})
}

func (s *HTTPServer) requireAuth(fn func(http.ResponseWriter, *http.Request, *auth.Session)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess, ok := s.svc.Auth.AuthenticateRequest(r)
		if !ok {
			writeErr(w, http.StatusUnauthorized, auth.ErrUnauthorized)
			return
		}
		fn(w, r, sess)
	}
}

func (s *HTTPServer) requireAIAuth(fn func(http.ResponseWriter, *http.Request, *auth.Session)) http.HandlerFunc {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request, sess *auth.Session) {
		if !s.svc.Auth.SessionHasAI(sess.ID) && !sess.AIEnabled {
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error": auth.ErrAIInviteRequired.Error(),
				"code":  "ai_invite_required",
			})
			return
		}
		fn(w, r, sess)
	})
}

func (s *HTTPServer) scopedService(w http.ResponseWriter, sess *auth.Session) (*app.Service, bool) {
	usvc, err := s.svc.ForSession(sess)
	if err != nil {
		writeErr(w, http.StatusForbidden, err)
		return nil, false
	}
	return usvc, true
}

func sessionOwner(sess *auth.Session) string {
	if sess != nil && sess.Role == auth.RoleUser {
		return sess.Username
	}
	return ""
}

func (s *HTTPServer) routes() {
	s.registerReleaseRoutes()
	s.registerAuthRoutes()
	s.registerFileRoutes()
	s.registerSVSRoutes()
	s.registerAudioToolsRoutes()
	s.registerAIRoutes()
	s.registerCloudRoutes()
	s.registerDesktopUpdateRoutes()

	if s.staticFS != nil {
		fserv := http.FileServer(http.FS(s.staticFS))
		s.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, "/api/") || strings.HasPrefix(r.URL.Path, "/internal/") {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			clean := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(r.URL.Path)), "/")
			if clean != "" {
				if f, err := s.staticFS.Open(clean); err == nil {
					f.Close()
					fserv.ServeHTTP(w, r)
					return
				}
			}
			r2 := r.Clone(r.Context())
			r2.URL.Path = "/"
			fserv.ServeHTTP(w, r2)
		})
	} else {
		// Headless API-only mode (tymp-server): provide a compact JSON service descriptor at GET /
		s.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"service":    "tymp-server",
				"apiVersion": APIVersion,
				"version":    app.Version,
				"headless":   true,
				"ping":       "/api/v1/ping",
			})
		})
	}
}

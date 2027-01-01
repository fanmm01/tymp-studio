package server

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"tymp-studio/internal/auth"
)

const maxReleaseManifestBytes = 1 << 20 // 1 MiB

var safeReleaseAssetNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

type hostedReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Size               int64  `json:"size,omitempty"`
	SHA256             string `json:"sha256,omitempty"`
}

type hostedWebBundle struct {
	Version              string `json:"version"`
	Name                 string `json:"name,omitempty"`
	URL                  string `json:"url"`
	SHA256               string `json:"sha256"`
	Size                 int64  `json:"size,omitempty"`
	MinNativeVersionCode int    `json:"minNativeVersionCode,omitempty"`
}

type hostedApkDelta struct {
	FromVersionCode int    `json:"fromVersionCode"`
	FromVersion     string `json:"fromVersion,omitempty"`
	FromSHA256      string `json:"fromSha256"`
	Name            string `json:"name,omitempty"`
	URL             string `json:"url"`
	PatchSHA256     string `json:"patchSha256"`
	PatchSize       int64  `json:"patchSize,omitempty"`
	TargetSHA256    string `json:"targetSha256"`
	TargetSize      int64  `json:"targetSize,omitempty"`
}

type hostedWebBundleDelta struct {
	FromVersion          string `json:"fromVersion"`
	ToVersion            string `json:"toVersion,omitempty"`
	Name                 string `json:"name,omitempty"`
	URL                  string `json:"url"`
	SHA256               string `json:"sha256"`
	Size                 int64  `json:"size,omitempty"`
	MinNativeVersionCode int    `json:"minNativeVersionCode,omitempty"`
}

type hostedReleaseManifest struct {
	TagName         string                 `json:"tag_name"`
	Name            string                 `json:"name,omitempty"`
	Body            string                 `json:"body,omitempty"`
	HTMLURL         string                 `json:"html_url,omitempty"`
	PublishedAt     string                 `json:"published_at,omitempty"`
	CreatedAt       string                 `json:"created_at,omitempty"`
	Prerelease      bool                   `json:"prerelease,omitempty"`
	Draft           bool                   `json:"draft,omitempty"`
	VersionCode     int                    `json:"versionCode,omitempty"`
	WebBundle       *hostedWebBundle       `json:"webBundle,omitempty"`
	WebBundleDeltas []hostedWebBundleDelta `json:"webBundleDeltas,omitempty"`
	ApkDeltas       []hostedApkDelta       `json:"apkDeltas,omitempty"`
	Assets          []hostedReleaseAsset   `json:"assets"`
}

// SetReleasesDir configures an optional local directory hosting self-distributed
// client release packages (latest.json + release binaries such as signed APKs).
func (s *HTTPServer) SetReleasesDir(dir string) {
	s.releasesDir = strings.TrimSpace(dir)
}

// SetPublicBaseURL sets the authoritative external base URL (e.g. from --public-url)
// so /api/v1/releases/latest does not rely on client-supplied Host or X-Forwarded-* headers.
func (s *HTTPServer) SetPublicBaseURL(raw string) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" {
		s.publicBaseURL = ""
		return
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return
	}
	s.publicBaseURL = u.Scheme + "://" + u.Host
}

func isValidAuthorityHost(h string) bool {
	if h == "" || strings.ContainsAny(h, " \t\r\n/\\@?#") {
		return false
	}
	u, err := url.Parse("http://" + h)
	if err != nil || u.Host != h || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	host := u.Hostname()
	if host == "" {
		return false
	}
	if port := u.Port(); port != "" {
		if _, err := net.LookupPort("tcp", port); err != nil {
			return false
		}
	}
	return true
}

func requestExternalBaseURL(r *http.Request, configuredPublicURL string) (baseURL string, fromDynamicHeader bool) {
	if configuredPublicURL != "" {
		return configuredPublicURL, false
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	host := strings.TrimSpace(r.Host)
	if !isValidAuthorityHost(host) {
		host = ""
	}
	// Only honor X-Forwarded-* when the immediate TCP peer is loopback (local trusted reverse proxy).
	if auth.IsLoopbackAddr(r.RemoteAddr) {
		if xfp := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")); xfp != "" {
			first := strings.ToLower(strings.TrimSpace(strings.Split(xfp, ",")[0]))
			if first == "https" || first == "http" {
				scheme = first
				fromDynamicHeader = true
			}
		}
		if xfh := strings.TrimSpace(r.Header.Get("X-Forwarded-Host")); xfh != "" {
			first := strings.TrimSpace(strings.Split(xfh, ",")[0])
			if isValidAuthorityHost(first) {
				host = first
				fromDynamicHeader = true
			}
		}
	}
	if host == "" {
		return "", fromDynamicHeader
	}
	return scheme + "://" + host, true
}

func isAllowedReleaseAssetFile(name string) bool {
	if !safeReleaseAssetNameRe.MatchString(name) {
		return false
	}
	low := strings.ToLower(name)
	if low == "latest.json" || strings.Contains(low, "..") {
		return false
	}
	allowedSuffixes := []string{
		".apk",
		".apkdelta",
		".sha256",
		".txt",
		".zip",
		".exe",
		".tar.gz",
		"-linux-amd64",
		"-linux-arm64",
	}
	for _, suf := range allowedSuffixes {
		if strings.HasSuffix(low, suf) {
			return true
		}
	}
	return false
}

func resolveSafeReleaseFile(rootDir, name string) (string, error) {
	if strings.TrimSpace(rootDir) == "" {
		return "", os.ErrNotExist
	}
	if !isAllowedReleaseAssetFile(name) {
		return "", errors.New("invalid release asset name")
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", err
	}
	candidate := filepath.Join(realRoot, name)
	realTarget, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(realRoot, realTarget)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") || strings.ContainsAny(rel, `/\`) {
		return "", errors.New("path escapes releases directory")
	}
	fi, err := os.Stat(realTarget)
	if err != nil || !fi.Mode().IsRegular() {
		return "", os.ErrNotExist
	}
	return realTarget, nil
}

func (s *HTTPServer) registerReleaseRoutes() {
	// Public read-only release metadata for in-app APK/client update checks.
	s.mux.HandleFunc("/api/v1/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		if strings.TrimSpace(s.releasesDir) == "" {
			writeErr(w, http.StatusNotFound, errors.New("server-hosted releases are not configured"))
			return
		}
		manifestPath := filepath.Join(s.releasesDir, "latest.json")
		f, err := os.Open(manifestPath)
		if err != nil {
			if os.IsNotExist(err) {
				writeErr(w, http.StatusNotFound, errors.New("no release manifest available yet"))
				return
			}
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		defer f.Close()

		raw, err := io.ReadAll(io.LimitReader(f, maxReleaseManifestBytes+1))
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		if len(raw) > maxReleaseManifestBytes {
			writeErr(w, http.StatusInternalServerError, errors.New("release manifest exceeds size limit"))
			return
		}
		var manifest hostedReleaseManifest
		if err := json.Unmarshal(raw, &manifest); err != nil {
			writeErr(w, http.StatusInternalServerError, errors.New("invalid release manifest json"))
			return
		}
		if strings.TrimSpace(manifest.TagName) == "" {
			writeErr(w, http.StatusNotFound, errors.New("release manifest has no tag_name"))
			return
		}

		baseURL, dynamic := requestExternalBaseURL(r, s.publicBaseURL)
		if dynamic {
			w.Header().Set("Cache-Control", "no-store")
		}
		if strings.TrimSpace(manifest.HTMLURL) == "" && baseURL != "" {
			manifest.HTMLURL = baseURL + "/"
		} else if strings.HasPrefix(manifest.HTMLURL, "/") && baseURL != "" {
			manifest.HTMLURL = baseURL + manifest.HTMLURL
		}

		resolvedAssets := make([]hostedReleaseAsset, 0, len(manifest.Assets))
		for _, a := range manifest.Assets {
			name := strings.TrimSpace(a.Name)
			if name == "" {
				continue
			}
			dl := strings.TrimSpace(a.BrowserDownloadURL)
			if dl == "" && isAllowedReleaseAssetFile(name) {
				dl = "/api/v1/releases/download/" + url.PathEscape(name)
			}
			if strings.HasPrefix(dl, "/") && baseURL != "" {
				dl = baseURL + dl
			}
			size := a.Size
			if size <= 0 && isAllowedReleaseAssetFile(name) {
				if p, serr := resolveSafeReleaseFile(s.releasesDir, name); serr == nil {
					if st, sterr := os.Stat(p); sterr == nil {
						size = st.Size()
					}
				}
			}
			resolvedAssets = append(resolvedAssets, hostedReleaseAsset{
				Name:               name,
				BrowserDownloadURL: dl,
				Size:               size,
				SHA256:             strings.TrimSpace(a.SHA256),
			})
		}
		manifest.Assets = resolvedAssets

		if manifest.WebBundle != nil {
			wb := *manifest.WebBundle
			wbURL := strings.TrimSpace(wb.URL)
			wbName := strings.TrimSpace(wb.Name)
			if wbURL == "" && wbName != "" && isAllowedReleaseAssetFile(wbName) {
				wbURL = "/api/v1/releases/download/" + url.PathEscape(wbName)
			}
			if strings.HasPrefix(wbURL, "/") && baseURL != "" {
				wbURL = baseURL + wbURL
			}
			wb.URL = wbURL
			if wb.Size <= 0 && wbName != "" && isAllowedReleaseAssetFile(wbName) {
				if p, serr := resolveSafeReleaseFile(s.releasesDir, wbName); serr == nil {
					if st, sterr := os.Stat(p); sterr == nil {
						wb.Size = st.Size()
					}
				}
			}
			manifest.WebBundle = &wb
		}

		if len(manifest.ApkDeltas) > 0 {
			resolvedDeltas := make([]hostedApkDelta, 0, len(manifest.ApkDeltas))
			for _, d := range manifest.ApkDeltas {
				dName := strings.TrimSpace(d.Name)
				dURL := strings.TrimSpace(d.URL)
				if dURL == "" && dName != "" && isAllowedReleaseAssetFile(dName) {
					dURL = "/api/v1/releases/download/" + url.PathEscape(dName)
				}
				if strings.HasPrefix(dURL, "/") && baseURL != "" {
					dURL = baseURL + dURL
				}
				d.Name = dName
				d.URL = dURL
				if d.PatchSize <= 0 && dName != "" && isAllowedReleaseAssetFile(dName) {
					if p, serr := resolveSafeReleaseFile(s.releasesDir, dName); serr == nil {
						if st, sterr := os.Stat(p); sterr == nil {
							d.PatchSize = st.Size()
						}
					}
				}
				resolvedDeltas = append(resolvedDeltas, d)
			}
			manifest.ApkDeltas = resolvedDeltas
		}

		if len(manifest.WebBundleDeltas) > 0 {
			resolvedWDs := make([]hostedWebBundleDelta, 0, len(manifest.WebBundleDeltas))
			for _, d := range manifest.WebBundleDeltas {
				dName := strings.TrimSpace(d.Name)
				dURL := strings.TrimSpace(d.URL)
				if dURL == "" && dName != "" && isAllowedReleaseAssetFile(dName) {
					dURL = "/api/v1/releases/download/" + url.PathEscape(dName)
				}
				if strings.HasPrefix(dURL, "/") && baseURL != "" {
					dURL = baseURL + dURL
				}
				d.Name = dName
				d.URL = dURL
				if d.Size <= 0 && dName != "" && isAllowedReleaseAssetFile(dName) {
					if p, serr := resolveSafeReleaseFile(s.releasesDir, dName); serr == nil {
						if st, sterr := os.Stat(p); sterr == nil {
							d.Size = st.Size()
						}
					}
				}
				resolvedWDs = append(resolvedWDs, d)
			}
			manifest.WebBundleDeltas = resolvedWDs
		}

		if r.Method == http.MethodHead {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			return
		}
		writeJSON(w, http.StatusOK, manifest)
	})

	// Public read-only release binary/checksum download endpoint.
	s.mux.HandleFunc("/api/v1/releases/download/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if strings.TrimSpace(s.releasesDir) == "" {
			writeErr(w, http.StatusNotFound, errors.New("server-hosted releases are not configured"))
			return
		}
		rawName := strings.TrimPrefix(r.URL.Path, "/api/v1/releases/download/")
		if rawName == "" || strings.Contains(rawName, "/") || strings.Contains(rawName, `\`) {
			writeErr(w, http.StatusBadRequest, errors.New("invalid release asset name"))
			return
		}
		decoded, err := url.PathUnescape(rawName)
		if err != nil || decoded == "" || strings.ContainsAny(decoded, `/\`) {
			writeErr(w, http.StatusBadRequest, errors.New("invalid release asset name"))
			return
		}
		targetPath, err := resolveSafeReleaseFile(s.releasesDir, decoded)
		if err != nil {
			if os.IsNotExist(err) {
				writeErr(w, http.StatusNotFound, errors.New("release asset not found"))
				return
			}
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		f, err := os.Open(targetPath)
		if err != nil {
			writeErr(w, http.StatusNotFound, errors.New("release asset not found"))
			return
		}
		defer f.Close()
		fi, err := f.Stat()
		if err != nil || !fi.Mode().IsRegular() {
			writeErr(w, http.StatusNotFound, errors.New("release asset not found"))
			return
		}

		low := strings.ToLower(decoded)
		switch {
		case strings.HasSuffix(low, ".apk"):
			w.Header().Set("Content-Type", "application/vnd.android.package-archive")
			w.Header().Set("Cache-Control", "public, max-age=300")
		case strings.HasSuffix(low, ".sha256"), strings.HasSuffix(low, ".txt"):
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Cache-Control", "no-cache")
		case strings.HasSuffix(low, ".zip"):
			w.Header().Set("Content-Type", "application/zip")
			w.Header().Set("Cache-Control", "public, max-age=300")
		default:
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Cache-Control", "public, max-age=300")
		}
		w.Header().Set("Content-Disposition", `attachment; filename="`+decoded+`"`)
		http.ServeContent(w, r, decoded, fi.ModTime(), f)
	})
}

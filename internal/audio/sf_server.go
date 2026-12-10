package audio

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

type SoundFontInfo struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Size  int64  `json:"size"`
	Found bool   `json:"found"`
}

type Server struct {
	sfPath string
}

func FindDefaultSoundFont(hint string) string {
	candidates := []string{
		hint,
		`D:\Program Files\MuseScore 4\sound\MS Basic.sf3`,
		`C:\Program Files\MuseScore 4\sound\MS Basic.sf3`,
		`/Applications/MuseScore 4.app/Contents/Resources/sound/MS Basic.sf3`,
		`/opt/musescore4/MS Basic.sf3`,
		`/usr/share/sounds/sf2/FluidR3_GM.sf2`,
		`/usr/share/sounds/sf3/MuseScore_General.sf3`,
	}
	for _, pattern := range []string{
		`/opt/musescore4/squashfs-root/share/*/sound/MS Basic.sf3`,
		`/usr/share/mscore4*/sound/MS Basic.sf3`,
	} {
		if matches, err := filepath.Glob(pattern); err == nil {
			candidates = append(candidates, matches...)
		}
	}
	for _, c := range candidates {
		if c != "" {
			if _, err := os.Stat(c); err == nil {
				return c
			}
		}
	}
	return ""
}

func NewServer(sfHint string) *Server {
	return &Server{sfPath: FindDefaultSoundFont(sfHint)}
}

func (s *Server) Info() SoundFontInfo {
	if s.sfPath == "" {
		return SoundFontInfo{Found: false}
	}
	st, err := os.Stat(s.sfPath)
	if err != nil {
		return SoundFontInfo{Found: false}
	}
	return SoundFontInfo{
		Name:  filepath.Base(s.sfPath),
		Path:  s.sfPath,
		Size:  st.Size(),
		Found: true,
	}
}

// ServeSoundFont streams MS Basic.sf3 / custom SF2 with Range & ETag caching.
func (s *Server) ServeSoundFont(w http.ResponseWriter, r *http.Request) {
	if s.sfPath == "" {
		http.Error(w, "no soundfont configured on server", http.StatusNotFound)
		return
	}
	f, err := os.Open(s.sfPath)
	if err != nil {
		http.Error(w, "soundfont unreadable", http.StatusNotFound)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		http.Error(w, "stat error", http.StatusInternalServerError)
		return
	}
	etag := fmt.Sprintf(`"sf-%d-%d"`, st.Size(), st.ModTime().Unix())
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "public, max-age=604800")
	w.Header().Set("Content-Type", "application/octet-stream")
	if strings.EqualFold(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	http.ServeContent(w, r, filepath.Base(s.sfPath), st.ModTime(), f)
}

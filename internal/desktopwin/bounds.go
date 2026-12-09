package desktopwin

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
)

const (
	PreferredWidth    = 1440
	PreferredHeight   = 900
	DefaultMinWidth   = 480
	DefaultMinHeight  = 360
	AbsoluteMinWidth  = 240
	AbsoluteMinHeight = 200
	FallbackWidth     = 1024
	FallbackHeight    = 640

	workAreaMargin = 12
	spaciousPad    = 40
	compactScale   = 0.94
)

// WorkArea represents a monitor's usable work area (excluding taskbar/dock)
// in Wails 96-DPI logical pixels.
type WorkArea struct {
	Width  int
	Height int
}

// WindowState stores persisted normal window dimensions (96-DPI logical px)
// and whether the user closed the desktop app while maximized.
type WindowState struct {
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	Maximized bool `json:"maximized"`
}

// ResolvedBounds is the final, screen-safe set of parameters passed to Wails.
type ResolvedBounds struct {
	Width     int
	Height    int
	MinWidth  int
	MinHeight int
	Maximized bool
}

// PhysicalToLogicalFloor converts physical pixels to Wails 96-DPI logical pixels,
// rounding down so winc.ScaleWithDPI(logical, dpi) <= physical never overflows RcWork.
func PhysicalToLogicalFloor(phys int, dpi uint32) int {
	if phys <= 0 {
		return 0
	}
	if dpi == 0 {
		dpi = 96
	}
	return (phys * 96) / int(dpi)
}

func clampInt(v, lo, hi int) int {
	if hi < lo {
		return lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func clampMinDim(defaultMin, absMin, workDim int) int {
	m := defaultMin
	if workDim-16 < m {
		m = workDim - 16
	}
	if m < absMin {
		m = absMin
	}
	if m > workDim {
		m = workDim
	}
	if m < 1 {
		m = 1
	}
	return m
}

// FitBoundsToWorkArea clamps initial or persisted window dimensions strictly inside
// the monitor's logical work area so the titlebar and all four resize borders stay visible.
func FitBoundsToWorkArea(work WorkArea, saved *WindowState) ResolvedBounds {
	if work.Width <= 0 || work.Height <= 0 {
		out := ResolvedBounds{
			Width:     FallbackWidth,
			Height:    FallbackHeight,
			MinWidth:  DefaultMinWidth,
			MinHeight: DefaultMinHeight,
		}
		if saved != nil && saved.Width > 0 && saved.Height > 0 {
			out.Width = clampInt(saved.Width, DefaultMinWidth, PreferredWidth)
			out.Height = clampInt(saved.Height, DefaultMinHeight, PreferredHeight)
			out.Maximized = saved.Maximized
		}
		return out
	}

	minW := clampMinDim(DefaultMinWidth, AbsoluteMinWidth, work.Width)
	minH := clampMinDim(DefaultMinHeight, AbsoluteMinHeight, work.Height)

	maxW := work.Width - workAreaMargin
	if maxW < minW {
		maxW = minW
	}
	if maxW > work.Width {
		maxW = work.Width
	}
	maxH := work.Height - workAreaMargin
	if maxH < minH {
		maxH = minH
	}
	if maxH > work.Height {
		maxH = work.Height
	}

	if saved != nil && saved.Width > 0 && saved.Height > 0 {
		return ResolvedBounds{
			Width:     clampInt(saved.Width, minW, maxW),
			Height:    clampInt(saved.Height, minH, maxH),
			MinWidth:  minW,
			MinHeight: minH,
			Maximized: saved.Maximized,
		}
	}

	var w, h int
	if work.Width >= PreferredWidth+spaciousPad && work.Height >= PreferredHeight+spaciousPad {
		w = PreferredWidth
		h = PreferredHeight
	} else {
		scaledW := int(math.Floor(float64(work.Width) * compactScale))
		scaledH := int(math.Floor(float64(work.Height) * compactScale))
		w = scaledW
		if w > PreferredWidth {
			w = PreferredWidth
		}
		h = scaledH
		if h > PreferredHeight {
			h = PreferredHeight
		}
	}

	return ResolvedBounds{
		Width:     clampInt(w, minW, maxW),
		Height:    clampInt(h, minH, maxH),
		MinWidth:  minW,
		MinHeight: minH,
		Maximized: false,
	}
}

// NextStateOnClose determines the window state to persist when closing the app.
// Minimized and fullscreen closes preserve the previously known normal dimensions.
func NextStateOnClose(prev WindowState, isNormal, isMaximized, isMinimized, isFullscreen bool, curW, curH int) WindowState {
	out := prev
	if isMinimized || isFullscreen {
		return out
	}
	if isMaximized {
		out.Maximized = true
		return out
	}
	if isNormal && curW > 0 && curH > 0 {
		out.Width = curW
		out.Height = curH
		out.Maximized = false
	}
	return out
}

// DefaultStatePath returns <UserConfigDir>/TympStudio/window_state.json.
func DefaultStatePath() string {
	dir, err := os.UserConfigDir()
	if err != nil || dir == "" {
		return ""
	}
	return filepath.Join(dir, "TympStudio", "window_state.json")
}

// LoadWindowState reads the persisted window state, returning nil on missing or invalid data.
func LoadWindowState(path string) *WindowState {
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var st WindowState
	if err := json.Unmarshal(data, &st); err != nil {
		return nil
	}
	if st.Width <= 0 || st.Height <= 0 {
		return nil
	}
	return &st
}

// SaveWindowState writes the window state atomically with user-private permissions (0600).
func SaveWindowState(path string, st WindowState) error {
	if path == "" || st.Width <= 0 || st.Height <= 0 {
		return nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

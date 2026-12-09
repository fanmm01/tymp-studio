package desktopwin

import (
	"os"
	"path/filepath"
	"testing"
)

func scaleWithDPI(logical int, dpi uint32) int {
	return (logical * int(dpi)) / 96
}

func TestPhysicalToLogicalFloorNeverExceedsWorkArea(t *testing.T) {
	cases := []struct {
		phys int
		dpi  uint32
	}{
		{1920, 96},
		{1032, 96},
		{1920, 120},
		{1020, 120},
		{1920, 144},
		{1008, 144},
		{1920, 168},
		{996, 168},
		{2560, 192},
		{1344, 192},
		{1366, 96},
		{720, 96},
		{1366, 120},
	}
	for _, tc := range cases {
		logical := PhysicalToLogicalFloor(tc.phys, tc.dpi)
		if logical <= 0 {
			t.Fatalf("phys=%d dpi=%d -> invalid logical=%d", tc.phys, tc.dpi, logical)
		}
		roundTrip := scaleWithDPI(logical, tc.dpi)
		if roundTrip > tc.phys {
			t.Fatalf("phys=%d dpi=%d -> logical=%d scaled back to %d > phys", tc.phys, tc.dpi, logical, roundTrip)
		}
	}
	if got := PhysicalToLogicalFloor(1280, 0); got != 1280 {
		t.Fatalf("dpi=0 should default to 96, got %d", got)
	}
	if got := PhysicalToLogicalFloor(-10, 144); got != 0 {
		t.Fatalf("negative phys should yield 0, got %d", got)
	}
}

func TestFitBoundsToWorkAreaMatrix(t *testing.T) {
	tests := []struct {
		name      string
		physW     int
		physH     int
		dpi       uint32
		saved     *WindowState
		wantExact *[2]int
		wantMax   bool
	}{
		{
			name:      "1080p@100% keeps 1440x900",
			physW:     1920,
			physH:     1032,
			dpi:       96,
			wantExact: &[2]int{1440, 900},
		},
		{
			name:  "1080p@125% clamps height inside 816",
			physW: 1920,
			physH: 1020,
			dpi:   120,
		},
		{
			name:  "1080p@150% fits inside 1280x672",
			physW: 1920,
			physH: 1008,
			dpi:   144,
		},
		{
			name:  "1080p@175% fits inside 1097x569",
			physW: 1920,
			physH: 996,
			dpi:   168,
		},
		{
			name:  "1440p@200% fits inside 1280x672",
			physW: 2560,
			physH: 1344,
			dpi:   192,
		},
		{
			name:  "1366x768@100% fits inside 1366x720",
			physW: 1366,
			physH: 720,
			dpi:   96,
		},
		{
			name:  "1024x600@100% netbook",
			physW: 1024,
			physH: 560,
			dpi:   96,
		},
		{
			name:  "800x600@100% compact",
			physW: 800,
			physH: 560,
			dpi:   96,
		},
		{
			name:  "400x300 extreme tiny display lowers min size",
			physW: 400,
			physH: 300,
			dpi:   96,
		},
		{
			name:  "200x180 degenerate display still fits",
			physW: 200,
			physH: 180,
			dpi:   96,
		},
		{
			name:  "saved 4K window clamped after switching to 1080p@150% laptop",
			physW: 1920,
			physH: 1008,
			dpi:   144,
			saved: &WindowState{Width: 2200, Height: 1200, Maximized: false},
		},
		{
			name:    "saved maximized state preserved while normal size clamped",
			physW:   1366,
			physH:   720,
			dpi:     96,
			saved:   &WindowState{Width: 1600, Height: 950, Maximized: true},
			wantMax: true,
		},
		{
			name:      "saved half-screen 640x620 restored accurately on 1080p@150%",
			physW:     1920,
			physH:     1008,
			dpi:       144,
			saved:     &WindowState{Width: 640, Height: 620, Maximized: false},
			wantExact: &[2]int{640, 620},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			work := WorkArea{
				Width:  PhysicalToLogicalFloor(tc.physW, tc.dpi),
				Height: PhysicalToLogicalFloor(tc.physH, tc.dpi),
			}
			got := FitBoundsToWorkArea(work, tc.saved)

			if got.MinWidth > got.Width || got.MinHeight > got.Height {
				t.Fatalf("min (%dx%d) exceeds size (%dx%d)", got.MinWidth, got.MinHeight, got.Width, got.Height)
			}
			if got.Width > work.Width || got.Height > work.Height {
				t.Fatalf("logical size (%dx%d) exceeds work (%dx%d)", got.Width, got.Height, work.Width, work.Height)
			}
			if scaleWithDPI(got.Width, tc.dpi) > tc.physW || scaleWithDPI(got.Height, tc.dpi) > tc.physH {
				t.Fatalf("scaled size (%dx%d) exceeds physical work (%dx%d)",
					scaleWithDPI(got.Width, tc.dpi), scaleWithDPI(got.Height, tc.dpi), tc.physW, tc.physH)
			}
			if scaleWithDPI(got.MinWidth, tc.dpi) > tc.physW || scaleWithDPI(got.MinHeight, tc.dpi) > tc.physH {
				t.Fatalf("scaled min (%dx%d) exceeds physical work (%dx%d)",
					scaleWithDPI(got.MinWidth, tc.dpi), scaleWithDPI(got.MinHeight, tc.dpi), tc.physW, tc.physH)
			}
			if got.Maximized != tc.wantMax {
				t.Fatalf("Maximized=%v, want %v", got.Maximized, tc.wantMax)
			}
			if tc.wantExact != nil && (got.Width != tc.wantExact[0] || got.Height != tc.wantExact[1]) {
				t.Fatalf("size=(%dx%d), want (%dx%d)", got.Width, got.Height, tc.wantExact[0], tc.wantExact[1])
			}
			// Half-screen snap should always be allowed on 1080p@150% (640px wide) and 1366x768 (683px wide).
			if work.Width >= 960 && got.MinWidth > 480 {
				t.Fatalf("MinWidth=%d too large for half-screen snap", got.MinWidth)
			}
		})
	}
}

func TestFitBoundsFallbackWhenWorkAreaUnknown(t *testing.T) {
	got := FitBoundsToWorkArea(WorkArea{}, nil)
	if got.Width != FallbackWidth || got.Height != FallbackHeight || got.MinWidth != DefaultMinWidth || got.MinHeight != DefaultMinHeight {
		t.Fatalf("unexpected fallback bounds: %+v", got)
	}
	saved := FitBoundsToWorkArea(WorkArea{}, &WindowState{Width: 920, Height: 580, Maximized: true})
	if saved.Width != 920 || saved.Height != 580 || !saved.Maximized {
		t.Fatalf("unexpected saved fallback bounds: %+v", saved)
	}
}

func TestNextStateOnClose(t *testing.T) {
	prev := WindowState{Width: 1100, Height: 620, Maximized: false}

	// Normal close updates size and clears maximized.
	s1 := NextStateOnClose(WindowState{Width: 1100, Height: 620, Maximized: true}, true, false, false, false, 860, 540)
	if s1 != (WindowState{Width: 860, Height: 540, Maximized: false}) {
		t.Fatalf("normal close got %+v", s1)
	}

	// Maximized close preserves previous normal width/height.
	s2 := NextStateOnClose(prev, false, true, false, false, 1920, 1080)
	if s2 != (WindowState{Width: 1100, Height: 620, Maximized: true}) {
		t.Fatalf("maximized close got %+v", s2)
	}

	// Minimized close ignores tiny iconified dimensions.
	s3 := NextStateOnClose(prev, false, false, true, false, 160, 28)
	if s3 != prev {
		t.Fatalf("minimized close corrupted state: %+v", s3)
	}

	// Fullscreen close preserves prior state.
	s4 := NextStateOnClose(prev, false, false, false, true, 1920, 1080)
	if s4 != prev {
		t.Fatalf("fullscreen close corrupted state: %+v", s4)
	}
}

func TestWindowStatePersistenceAndCorruptJSON(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "TympStudio", "window_state.json")

	if got := LoadWindowState(p); got != nil {
		t.Fatalf("expected nil for missing file, got %+v", got)
	}

	want := WindowState{Width: 980, Height: 610, Maximized: true}
	if err := SaveWindowState(p, want); err != nil {
		t.Fatalf("SaveWindowState failed: %v", err)
	}
	got := LoadWindowState(p)
	if got == nil || *got != want {
		t.Fatalf("loaded %+v, want %+v", got, want)
	}

	// Corrupt JSON must degrade safely to nil.
	if err := os.WriteFile(p, []byte("{bad-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := LoadWindowState(p); got != nil {
		t.Fatalf("expected nil for corrupt JSON, got %+v", got)
	}

	// Zero dimensions must degrade safely to nil.
	if err := os.WriteFile(p, []byte(`{"width":0,"height":500}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := LoadWindowState(p); got != nil {
		t.Fatalf("expected nil for zero-width state, got %+v", got)
	}
}

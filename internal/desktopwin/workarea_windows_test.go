//go:build windows

package desktopwin

import "testing"

func TestPrimaryWorkAreaReturnsValidLogicalBounds(t *testing.T) {
	wa, ok := PrimaryWorkArea()
	if !ok {
		t.Fatal("PrimaryWorkArea() returned ok=false on Windows")
	}
	if wa.Width < 240 || wa.Height < 200 {
		t.Fatalf("unexpected primary work area: %+v", wa)
	}
	t.Logf("host primary logical RcWork: %dx%d", wa.Width, wa.Height)
}

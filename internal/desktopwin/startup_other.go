//go:build !windows

package desktopwin

import (
	"fmt"
	"os"
)

// IsProcessElevated returns false on non-Windows platforms.
func IsProcessElevated() bool { return false }

// ElevatedWebViewDataPath returns empty on non-Windows platforms.
func ElevatedWebViewDataPath() string { return "" }

// ShowFatalError prints the fatal startup error to stderr on non-Windows platforms.
func ShowFatalError(title, detail string) {
	fmt.Fprintf(os.Stderr, "%s: %s\n", title, detail)
}

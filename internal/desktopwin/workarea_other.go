//go:build !windows

package desktopwin

// PrimaryWorkArea returns false on non-Windows platforms; callers fall back to
// safe defaults and Wails runtime.ScreenGetAll inside OnStartup.
func PrimaryWorkArea() (WorkArea, bool) {
	return WorkArea{}, false
}

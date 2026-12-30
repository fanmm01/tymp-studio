//go:build windows

package desktopwin

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procMessageBoxW = modUser32.NewProc("MessageBoxW")

// IsProcessElevated reports whether the current Windows process is running with
// elevated (Administrator) privileges.
func IsProcessElevated() bool {
	tok := windows.GetCurrentProcessToken()
	return tok.IsElevated()
}

// ElevatedWebViewDataPath returns a dedicated WebView2 user-data directory for
// Administrator launches so elevated WebView2 never deadlocks sharing a normal-user EBWebView profile.
func ElevatedWebViewDataPath() string {
	if !IsProcessElevated() {
		return ""
	}
	if cacheDir, err := os.UserCacheDir(); err == nil && cacheDir != "" {
		return filepath.Join(cacheDir, "TympStudio", "WebView2-Admin")
	}
	return filepath.Join(os.TempDir(), "TympStudio-WebView2-Admin")
}

// ShowFatalError logs a startup failure to %LOCALAPPDATA%\TympStudio\startup_error.log
// and displays a native Windows error dialog so -H windowsgui never fails silently.
func ShowFatalError(title, detail string) {
	if cacheDir, err := os.UserCacheDir(); err == nil && cacheDir != "" {
		logDir := filepath.Join(cacheDir, "TympStudio")
		if os.MkdirAll(logDir, 0o755) == nil {
			logPath := filepath.Join(logDir, "startup_error.log")
			entry := fmt.Sprintf("[%s] %s: %s\n", time.Now().Format(time.RFC3339), title, detail)
			if f, ferr := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); ferr == nil {
				_, _ = f.WriteString(entry)
				_ = f.Close()
			}
		}
	}
	if procMessageBoxW.Find() != nil {
		return
	}
	tPtr, err1 := syscall.UTF16PtrFromString(title)
	mPtr, err2 := syscall.UTF16PtrFromString(detail)
	if err1 != nil || err2 != nil {
		return
	}
	const mbOKError = 0x00000010 // MB_OK | MB_ICONERROR
	_, _, _ = procMessageBoxW.Call(0, uintptr(unsafe.Pointer(mPtr)), uintptr(unsafe.Pointer(tPtr)), mbOKError)
}

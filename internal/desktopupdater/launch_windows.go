//go:build windows

package desktopupdater

import (
	"fmt"
	"os/exec"
	"strings"
	"syscall"
	"unsafe"
)

var (
	shell32DLL    = syscall.NewLazyDLL("shell32.dll")
	procShellExec = shell32DLL.NewProc("ShellExecuteW")
)

func launchWindowsInstaller(absPath string, silent bool) error {
	args := []string{"/SP-", "/CLOSEAPPLICATIONS", "/RESTARTAPPLICATIONS"}
	if silent {
		args = []string{"/VERYSILENT", "/SUPPRESSMSGBOXES", "/CLOSEAPPLICATIONS", "/RESTARTAPPLICATIONS"}
	}
	cmd := exec.Command(absPath, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: 0x00000008, // DETACHED_PROCESS
	}
	if err := cmd.Start(); err != nil {
		// Fallback to ShellExecuteW("open") when an installer requests UAC elevation (ERROR_ELEVATION_REQUIRED = 740).
		if seErr := shellExecuteWindows("open", absPath, strings.Join(args, " ")); seErr != nil {
			return fmt.Errorf("launch installer failed: %w (ShellExecute fallback: %v)", err, seErr)
		}
		return nil
	}
	_ = cmd.Process.Release()
	return nil
}

func shellExecuteWindows(verb, file, params string) error {
	vPtr, err := syscall.UTF16PtrFromString(verb)
	if err != nil {
		return err
	}
	fPtr, err := syscall.UTF16PtrFromString(file)
	if err != nil {
		return err
	}
	var pPtr *uint16
	if params != "" {
		pPtr, err = syscall.UTF16PtrFromString(params)
		if err != nil {
			return err
		}
	}
	r, _, callErr := procShellExec.Call(
		0,
		uintptr(unsafe.Pointer(vPtr)),
		uintptr(unsafe.Pointer(fPtr)),
		uintptr(unsafe.Pointer(pPtr)),
		0,
		1, // SW_SHOWNORMAL
	)
	if r <= 32 {
		return fmt.Errorf("ShellExecuteW returned %d (%v)", r, callErr)
	}
	return nil
}

func revealFileInOS(absPath string) error {
	cmd := exec.Command("explorer.exe", "/select,"+absPath)
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func openURLInOS(rawURL string) error {
	// Use ShellExecuteW directly rather than `cmd /c start` so URL metacharacters (&, ^, |) cannot be interpreted by cmd.exe.
	return shellExecuteWindows("open", rawURL, "")
}

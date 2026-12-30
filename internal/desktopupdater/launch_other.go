//go:build !windows

package desktopupdater

import (
	"errors"
	"os/exec"
	"path/filepath"
	"runtime"
)

func launchWindowsInstaller(_ string, _ bool) error {
	return errors.New("Windows .exe installer launch is only supported on Windows")
}

func revealFileInOS(absPath string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", "-R", absPath)
	default:
		cmd = exec.Command("xdg-open", filepath.Dir(absPath))
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func openURLInOS(rawURL string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", rawURL)
	default:
		cmd = exec.Command("xdg-open", rawURL)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

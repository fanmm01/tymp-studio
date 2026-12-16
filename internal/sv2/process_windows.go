//go:build windows

package sv2

import (
	"bytes"
	"context"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

// DetectSV2Process checks (read-only) whether Synthesizer V Studio 2 (synthv-studio.exe)
// is currently running on Windows so the UI can distinguish "SV2 not open" from
// "SV2 open without SV2RealtimeBridge.lua started".
func DetectSV2Process() (running bool, count int) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "tasklist", "/FI", "IMAGENAME eq synthv-studio.exe", "/NH", "/FO", "CSV")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return false, 0
	}
	for _, line := range bytes.Split(out, []byte("\n")) {
		s := strings.ToLower(strings.TrimSpace(string(line)))
		if strings.Contains(s, "synthv-studio.exe") {
			count++
		}
	}
	return count > 0, count
}

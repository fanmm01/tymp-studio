//go:build !windows

package audiotools

import "os/exec"

func hideWindow(_ *exec.Cmd) {}

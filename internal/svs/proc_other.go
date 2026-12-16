//go:build !windows

package svs

import "os/exec"

func hideWindow(_ *exec.Cmd) {}

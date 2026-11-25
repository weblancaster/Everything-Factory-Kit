//go:build windows

package cli

import "os/exec"

func setHookGroup(*exec.Cmd) {}

// killHook kills the hook process only: Windows has no process group to signal here.
func killHook(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

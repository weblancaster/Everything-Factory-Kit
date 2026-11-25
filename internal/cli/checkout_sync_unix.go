//go:build !windows

package cli

import (
	"os/exec"
	"syscall"
)

// setHookGroup starts the hook in its own process group, so killing it reaches its children.
func setHookGroup(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

// killHook SIGKILLs the hook's whole process group (the hook is its leader).
func killHook(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	_ = cmd.Process.Kill()
}

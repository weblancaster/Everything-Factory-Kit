//go:build !windows

package worker

import (
	"os/exec"
	"syscall"
)

func shellArgv(s string) []string { return []string{"/bin/sh", "-c", s} }

func setGroup(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

func killGroup(pgid int, hard bool) {
	sig := syscall.SIGTERM
	if hard {
		sig = syscall.SIGKILL
	}
	_ = syscall.Kill(-pgid, sig)
}

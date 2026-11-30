//go:build !windows

package worker

import (
	"errors"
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

// sysKill is syscall.Kill; a test seam for GroupAlive's errno handling.
var sysKill = syscall.Kill

// GroupAlive reports whether any process is in group pgid (signal 0 to the group). EPERM means the
// group exists but a member refuses the signal (a setuid or other-uid process): it is alive.
func GroupAlive(pgid int) bool {
	if pgid <= 1 {
		return false
	}
	err := sysKill(-pgid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// KillGroup SIGKILLs group pgid (stale worker sweep).
func KillGroup(pgid int) {
	if pgid > 1 {
		killGroup(pgid, true)
	}
}

// FreeMB is the free space available to unprivileged users on the filesystem holding path; -1 if unknown.
func FreeMB(path string) int64 {
	var st syscall.Statfs_t
	if syscall.Statfs(path, &st) != nil {
		return -1
	}
	return int64(st.Bavail) * int64(st.Bsize) / (1 << 20)
}

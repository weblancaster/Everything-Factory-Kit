//go:build windows

package worker

import (
	"os"
	"os/exec"
	"strconv"
)

func shellArgv(s string) []string { return []string{"cmd.exe", "/C", s} }

func setGroup(*exec.Cmd) {}

// killGroup kills the process tree (Windows has no SIGTERM; both phases force-kill).
func killGroup(pid int, _ bool) {
	_ = exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid)).Run()
	if p, err := os.FindProcess(pid); err == nil {
		_ = p.Kill()
	}
}

// GroupAlive is unknown on windows; the sweep treats recorded workers as alive and never kills them.
func GroupAlive(int) bool { return true }

// KillGroup is a no-op on windows (no recorded pgid semantics).
func KillGroup(int) {}

// FreeMB is unknown on windows (-1): DISK_LOW is not enforced there.
func FreeMB(string) int64 { return -1 }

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

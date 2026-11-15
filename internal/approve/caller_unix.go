//go:build !windows

package approve

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// currentCaller reads the parent pid, its process name (ps) and stdin's tty path (ps -o tty).
// Best effort: blanks when unavailable.
func currentCaller() Caller {
	c := Caller{PPID: os.Getppid()}
	if out, err := exec.Command("ps", "-o", "comm=", "-p", strconv.Itoa(c.PPID)).Output(); err == nil {
		c.Parent = strings.TrimSpace(string(out))
	}
	if c.Parent == "" {
		c.Parent = "unknown"
	}
	if out, err := exec.Command("ps", "-o", "tty=", "-p", strconv.Itoa(os.Getpid())).Output(); err == nil {
		if t := strings.TrimSpace(string(out)); t != "" && t != "??" && t != "?" {
			if !strings.HasPrefix(t, "/dev/") {
				t = "/dev/" + t
			}
			c.TTY = t
		}
	}
	return c
}

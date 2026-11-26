//go:build darwin

package procstat

import (
	"context"
	"os/exec"
	"time"
)

// Supported reports whether this platform has a Source.
const Supported = true

// NewSource runs ps (builds are CGO_ENABLED=0, so no libproc). unit is unused on macOS.
func NewSource(string) Source { return darwinSource{} }

type darwinSource struct{}

func (darwinSource) Rusage() (time.Duration, time.Duration, error) { return rusage() }

// Procs runs `ps -axo pid=,ppid=,rss=,time= -S`; -S adds each process's reaped children to its
// time, like Linux cutime/cstime, so an exited grandchild's CPU stays counted.
func (darwinSource) Procs(int) ([]Proc, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ps", "-axo", "pid=,ppid=,rss=,time=", "-S").Output()
	if err != nil {
		return nil, err
	}
	return parsePS(out), nil
}

func (darwinSource) Cgroup() (Cgroup, bool) { return Cgroup{}, false }

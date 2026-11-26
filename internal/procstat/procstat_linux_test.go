//go:build linux

package procstat

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// The tree's RSS is the exact resident count (statm, as ps and VmRSS report it), not the stat
// field's per-CPU-cached approximation, which drifts by megabytes on many-core hosts.
func TestLinuxProcsRSSIsStatm(t *testing.T) {
	src := NewSource("").(*linuxSource)
	self := os.Getpid()
	statm := func() int64 {
		b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(self), "statm"))
		if err != nil {
			t.Fatal(err)
		}
		n, _ := parseStatm(b)
		return n * src.page
	}
	// Burn some allocations across goroutines so the cached counter drifts from the exact one.
	done := make(chan struct{})
	for i := 0; i < 8; i++ {
		go func() {
			var keep [][]byte
			for j := 0; j < 2000; j++ {
				keep = append(keep, make([]byte, 64<<10))
			}
			_ = keep
			done <- struct{}{}
		}()
	}
	for i := 0; i < 8; i++ {
		<-done
	}
	for try := 0; try < 50; try++ {
		before := statm()
		procs, err := src.Procs(self)
		after := statm()
		if err != nil {
			t.Fatal(err)
		}
		if before != after {
			continue // memory moved mid-read: try again
		}
		if procs[0].PID != self || procs[0].RSS != before {
			t.Fatalf("root RSS = %d, statm = %d", procs[0].RSS, before)
		}
		return
	}
	t.Skip("memory never settled between reads")
}

// Each process carries its start time (the pid-reuse key) and its age from /proc/uptime: a child
// started just now is younger than one window.
func TestLinuxProcsStartAndAge(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Skip(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	procs, err := NewSource("").Procs(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range procs {
		if p.PID == cmd.Process.Pid {
			if p.Start == 0 || p.Age > 5*time.Second {
				t.Fatalf("child start=%d age=%v", p.Start, p.Age)
			}
			return
		}
	}
	t.Fatalf("child %d not in %+v", cmd.Process.Pid, procs)
}

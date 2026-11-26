package cli

import (
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/procstat"
)

type fakeResSource struct{ cpu time.Duration }

func (f *fakeResSource) Rusage() (time.Duration, time.Duration, error) {
	f.cpu += 10 * time.Millisecond
	return f.cpu, 0, nil
}
func (f *fakeResSource) Procs(int) ([]procstat.Proc, error) {
	return []procstat.Proc{{PID: os.Getpid(), PPID: 1, RSS: 4 << 20}}, nil
}
func (f *fakeResSource) Cgroup() (procstat.Cgroup, bool) { return procstat.Cgroup{}, false }

func fakeResources(t *testing.T) {
	t.Helper()
	origSrc, origEvery := newResourceSource, resourceEvery
	newResourceSource = func(string) procstat.Source { return &fakeResSource{} }
	resourceEvery = 20 * time.Millisecond
	t.Cleanup(func() { newResourceSource, resourceEvery = origSrc, origEvery })
}

// The sampler never starts under --once: one tick has no window to measure.
func TestDaemonOnceWritesNoResources(t *testing.T) {
	daemonSetup(t, "HUMAN")
	fakeResources(t)
	if c, o, e := run(t, nil, "daemon", "--once"); c != 0 {
		t.Fatal(o, e)
	}
	if _, err := os.Stat(procstat.Path(".factory")); !os.IsNotExist(err) {
		t.Fatalf("--once wrote %s: %v", procstat.Path(".factory"), err)
	}
}

// AC-12: a file left by an earlier daemon (reset keeps locks/) is overwritten once the new daemon
// samples; the long-running loop keeps writing fresh samples of its own pid.
func TestDaemonLoopWritesResources(t *testing.T) {
	daemonSetup(t, "HUMAN")
	fakeResources(t)
	path := procstat.Path(".factory")
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	old := int64(999)
	oldAt := time.Now().Add(-time.Hour).UTC()
	if err := procstat.Write(path, procstat.File{PID: 1, SampledAt: oldAt, WorkspacesBytes: &old, WorkspacesSampledAt: &oldAt}); err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(".worktrees/t1", 0o755)
	_ = os.WriteFile(".worktrees/t1/f", make([]byte, 50), 0o644)
	var (
		c      int
		out, e string
		wg     sync.WaitGroup
	)
	wg.Add(1)
	go func() { defer wg.Done(); c, out, e = run(t, nil, "daemon", "--interval", "1h") }()
	deadline := time.Now().Add(15 * time.Second)
	var f procstat.File
	for {
		var ok bool
		if f, ok = procstat.Read(path); ok && f.PID == os.Getpid() && f.CPUPct != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no fresh sample: %+v", f)
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = syscall.Kill(os.Getpid(), syscall.SIGTERM)
	wg.Wait()
	if c != 0 {
		t.Fatal(c, out, e)
	}
	if !f.SampledAt.After(oldAt) || f.Processes == nil || *f.Processes != 1 || f.MemBytes == nil || *f.MemBytes != 4<<20 ||
		f.WorkspacesBytes == nil || *f.WorkspacesBytes != 50 {
		t.Fatalf("%+v", f)
	}
}

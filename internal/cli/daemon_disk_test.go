package cli

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// diskDaemon builds a daemon over one queued task with a stubbed free-space probe and a fake clock.
func diskDaemon(t *testing.T, workers int) (*daemon, *bytes.Buffer, *atomic.Int64, *time.Time) {
	t.Helper()
	parallelSetup(t, 1, workers, "0")
	// A DISK_LOW refusal leaves the worktree behind, so the next claim is a retry that syncs origin/main (#410).
	gitT(t, "push", "-q", "origin", "main")
	var free atomic.Int64
	free.Store(100)
	old := nextFreeMB
	nextFreeMB = func(string) int64 { return free.Load() }
	t.Cleanup(func() { nextFreeMB = old })
	cfg := ".factory/efk.yaml"
	b, _ := os.ReadFile(cfg)
	if err := os.WriteFile(cfg, append(b, "  min_free_disk_mb: 2048\n"...), 0o644); err != nil {
		t.Fatal(err)
	}
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	var logs bytes.Buffer
	clock := time.Date(2026, 11, 19, 5, 0, 0, 0, time.UTC)
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &logs, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	d.now = func() time.Time { return clock }
	return d, &logs, &free, &clock
}

// count is the number of log lines containing sub.
func count(logs *bytes.Buffer, sub string) int {
	n := 0
	for _, l := range strings.Split(logs.String(), "\n") {
		if strings.Contains(l, sub) {
			n++
		}
	}
	return n
}

// waitRuns makes t wait for every run a tick of d dispatched (d.dispatch: goroutines counted in
// d.wg) before t returns. Cleanups run last-in first-out, so a daemon built after the test's
// t.Chdir waits here before the working directory is restored: a late run would otherwise run its
// git (`worktree add` in produce resolves the cwd) in the directory the test started in.
func waitRuns(t *testing.T, d *daemon) {
	t.Helper()
	t.Cleanup(d.wg.Wait)
}

func tickWait(t *testing.T, d *daemon) {
	t.Helper()
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	d.wg.Wait()
}

// AC-1, AC-2, AC-4: both dispatch paths retry after DISK_LOW.
func TestDaemonRetriesDiskLow(t *testing.T) {
	for _, workers := range []int{1, 4} {
		t.Run(fmt.Sprintf("workers%d", workers), func(t *testing.T) { diskRetry(t, workers) })
	}
}

func diskRetry(t *testing.T, workers int) {
	{
		d, logs, free, clock := diskDaemon(t, workers)
		for i := 0; i < 3; i++ { // AC-2: three ticks inside 10 min
			tickWait(t, d)
			*clock = clock.Add(time.Minute)
		}
		if n := count(logs, "DISK_LOW"); n != 1 || count(logs, "disk_ok") != 0 {
			t.Fatalf("workers %d: DISK_LOW lines %d\n%s", workers, n, logs)
		}
		if task(t, "q.t01").Status != board.StatusQueued {
			t.Fatalf("workers %d: claimed while disk low", workers)
		}
		free.Store(50000)
		tickWait(t, d)
		if task(t, "q.t01").Status != board.StatusSubmitted {
			t.Fatalf("workers %d: not dispatched after recovery\n%s", workers, logs)
		}
		if n := count(logs, `"step":"disk_ok"`); n != 1 {
			t.Fatalf("workers %d: disk_ok lines %d\n%s", workers, n, logs)
		}
		tickWait(t, d)
		if n := count(logs, `"step":"disk_ok"`); n != 1 {
			t.Fatalf("workers %d: disk_ok repeated", workers)
		}
	}
}

// AC-2: after 10 minutes a still-low disk logs again.
func TestDaemonDiskLowRelogsAfterWindow(t *testing.T) {
	d, logs, _, clock := diskDaemon(t, 1)
	tickWait(t, d)
	*clock = clock.Add(11 * time.Minute)
	tickWait(t, d)
	if n := count(logs, "DISK_LOW"); n != 2 {
		t.Fatalf("%d\n%s", n, logs)
	}
}

// AC-4: a task never refused logs no disk_ok.
func TestDaemonNoDiskOkWithoutRefusal(t *testing.T) {
	d, logs, free, _ := diskDaemon(t, 1)
	free.Store(50000)
	tickWait(t, d)
	if count(logs, "disk_ok") != 0 || task(t, "q.t01").Status != board.StatusSubmitted {
		t.Fatal(logs.String())
	}
}

// AC-3: other errors are still skipped until the status changes.
func TestDaemonStillSkipsNonRetryable(t *testing.T) {
	d, logs, _, _ := diskDaemon(t, 1)
	q1 := &board.Task{TaskID: "q.t01", Status: board.StatusQueued}
	d.finish("produce", "q.t01", skipKey(q1.Status, q1.Attempt), efkerr.New("WORKSPACE_FAILED", "x"), nil)
	if !d.skipped(q1) || d.skipped(&board.Task{TaskID: "q.t01", Status: board.StatusSubmitted}) {
		t.Fatal("WORKSPACE_FAILED not skipped")
	}
	q2 := &board.Task{TaskID: "q.t02", Status: board.StatusQueued}
	d.finish("produce", "q.t02", skipKey(q2.Status, q2.Attempt), efkerr.New("DISK_LOW", "x"), nil)
	if d.skipped(q2) {
		t.Fatal("DISK_LOW skipped")
	}
	_ = logs
}

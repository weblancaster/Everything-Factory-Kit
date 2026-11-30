//go:build unix

package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// claimTask seeds task id as claimed by run (no worker is started).
func claimTask(t *testing.T, id, run string) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: id, Role: "engineer"}); err != nil {
			return err
		}
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: run}})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func expiredEvents(t *testing.T) []eventlog.RunData {
	t.Helper()
	var out []eventlog.RunData
	for _, ev := range events(t) {
		if ev.Type == "claim_expired" {
			var d eventlog.RunData
			_ = json.Unmarshal(ev.Data, &d)
			out = append(out, d)
		}
	}
	return out
}

func sweepLines(t *testing.T, logs string) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, m := range logLines(t, logs) {
		if m["step"] == "sweep" {
			out = append(out, m)
		}
	}
	return out
}

func newSweepDaemon(t *testing.T) (*daemon, *bytes.Buffer) {
	t.Helper()
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	var logs bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &logs, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	waitRuns(t, d)
	return d, &logs
}

// A run that a tick dispatched has finished when the test that ticked returns. The worker blocks
// until released; the release comes only after the subtest returned, or after 300ms. If the
// subtest returns without waiting, the worker is still blocked at that point and the test fails.
// The parent's own t.Chdir keeps a late run out of the package directory.
func TestNewSweepDaemonWaitsForDispatchedRuns(t *testing.T) {
	t.Chdir(t.TempDir())
	started, release, returned := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var finished atomic.Bool
	go func() {
		select {
		case <-started:
		case <-returned: // the subtest failed before the worker ran
		}
		select {
		case <-returned:
		case <-time.After(300 * time.Millisecond):
		}
		close(release)
	}()
	var d *daemon
	t.Run("tick", func(t *testing.T) {
		parallelSetup(t, 0, 2, "0")
		queue(t, "w1")
		d, _ = newSweepDaemon(t)
		d.worker = func(*board.Task, string) (map[string]any, error) {
			close(started)
			<-release
			finished.Store(true)
			return nil, nil
		}
		if err := d.tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		select { // the worktree add ran in this subtest's directory before the worker started
		case <-started:
		case <-time.After(time.Minute):
			t.Fatal("the tick dispatched no run")
		}
	})
	done := finished.Load()
	close(returned)
	if d != nil {
		d.wg.Wait() // a late run settles before this test's own cleanups
	}
	if !done {
		t.Fatal("the subtest returned while the run its tick dispatched was still blocked")
	}
}

func TestDaemonSweepExpiresDeadClaim(t *testing.T) {
	parallelSetup(t, 0, 1, "0")
	claimTask(t, "c1", "r-old")
	pg := orphan(t, "r-old")
	worker.KillGroup(pg)
	waitDead(pg)
	c, out, e := run(t, nil, "daemon", "--once")
	if c != 0 {
		t.Fatal(out, e)
	}
	ex := expiredEvents(t)
	if len(ex) != 1 || ex[0].RunID != "r-old" || ex[0].TaskID != "c1" || ex[0].ErrorCode != "WORKER_GONE" {
		t.Fatalf("%+v", ex)
	}
	// startup sweep expires it; the tick sweep then finds nothing: exactly one line
	ls := sweepLines(t, out)
	if len(ls) != 1 || len(ls[0]) != 4 || ls[0]["ts"] == nil || ls[0]["task_id"] != nil {
		t.Fatalf("%v", ls)
	}
	if x, _ := ls[0]["expired"].([]any); len(x) != 1 || x[0] != "c1" {
		t.Fatalf("%v", ls[0])
	}
	if k, ok := ls[0]["killed"].([]any); !ok || len(k) != 0 {
		t.Fatalf("%v", ls[0])
	}
}

func TestDaemonSweepLeavesLiveClaim(t *testing.T) {
	parallelSetup(t, 0, 1, "0")
	claimTask(t, "c1", "r1")
	pg := orphan(t, "r1")
	c, out, e := run(t, nil, "daemon", "--once")
	if c != 0 || len(expiredEvents(t)) != 0 || !worker.GroupAlive(pg) || len(sweepLines(t, out)) != 0 {
		t.Fatal(c, out, e)
	}
	if task(t, "c1").Status != board.StatusClaimed {
		t.Fatal("claim changed")
	}
}

func TestDaemonSweepSkipsBusyThenExpires(t *testing.T) {
	parallelSetup(t, 0, 2, "0")
	claimTask(t, "c1", "r1")
	pg := orphan(t, "r1")
	worker.KillGroup(pg)
	waitDead(pg)
	d, logs := newSweepDaemon(t)
	d.busy["c1"] = 1
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(expiredEvents(t)) != 0 {
		t.Fatal("busy task expired")
	}
	delete(d.busy, "c1")
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if ex := expiredEvents(t); len(ex) != 1 || ex[0].RunID != "r1" {
		t.Fatalf("%+v %s", ex, logs)
	}
}

// The snapshot is a value copy: deleting from busy while the sweep is in flight changes nothing.
func TestDaemonSweepBusySnapshotIsACopy(t *testing.T) {
	parallelSetup(t, 0, 2, "0")
	claimTask(t, "c1", "r1")
	pg := orphan(t, "r1")
	worker.KillGroup(pg)
	waitDead(pg)
	d, _ := newSweepDaemon(t)
	d.busy["c1"] = 1
	started, resume := make(chan struct{}), make(chan struct{})
	old := sweepRunsFn
	t.Cleanup(func() { sweepRunsFn = old })
	sweepRunsFn = func(ctx context.Context, dir string, o sweepOpts) ([]string, []string, error) {
		close(started)
		<-resume // barrier: the sweep has its SkipTask, the test now mutates busy
		return old(ctx, dir, o)
	}
	done := make(chan error)
	go func() { done <- d.tick(context.Background()) }()
	<-started
	d.mu.Lock()
	delete(d.busy, "c1")
	d.mu.Unlock()
	close(resume)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if len(expiredEvents(t)) != 0 {
		t.Fatal("expired despite snapshot")
	}
	if _, err := os.Stat(filepath.Join(".factory", "runs", "r1", "pgid")); err != nil {
		t.Fatal("pgid touched", err)
	}
}

func TestDaemonSweepIgnoresNoPgidClaim(t *testing.T) {
	parallelSetup(t, 0, 1, "0")
	claimTask(t, "c1", "r1")
	for range 2 {
		if c, out, e := run(t, nil, "daemon", "--once"); c != 0 || len(sweepLines(t, out)) != 0 {
			t.Fatal(c, out, e)
		}
	}
	if len(expiredEvents(t)) != 0 || task(t, "c1").Status != board.StatusClaimed {
		t.Fatal("no-pgid claim expired")
	}
}

func TestDaemonSweepQuietWhenNothingToDo(t *testing.T) {
	parallelSetup(t, 0, 1, "0")
	if c, out, e := run(t, nil, "daemon", "--once"); c != 0 || len(sweepLines(t, out)) != 0 {
		t.Fatal(c, out, e)
	}
}

func TestDaemonSweepErrorLoggedTickContinues(t *testing.T) {
	runlog := parallelSetup(t, 1, 1, "0")
	old := sweepRunsFn
	t.Cleanup(func() { sweepRunsFn = old })
	sweepRunsFn = func(context.Context, string, sweepOpts) ([]string, []string, error) {
		return []string{"x"}, []string{"y"}, errors.New("boom")
	}
	d, logs := newSweepDaemon(t)
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	d.wg.Wait()
	ls := sweepLines(t, logs.String())
	if len(ls) != 1 || len(ls[0]) != 3 || ls[0]["error"] != "boom" || ls[0]["ts"] == nil {
		t.Fatalf("%v", ls)
	}
	if _, s := maxOverlap(t, runlog); s != 1 {
		t.Fatalf("queued task not attempted: %s", logs)
	}
}

// A failed Mutate removes no pgid file and kills no group.
func TestSweepRunsFailedMutateHasNoSideEffects(t *testing.T) {
	parallelSetup(t, 0, 1, "0")
	claimTask(t, "c1", "r1")
	dead := orphan(t, "r1")
	worker.KillGroup(dead)
	waitDead(dead)
	live := orphan(t, "r-stale")
	sweepAfterDecide = func() error { return errors.New("inject") }
	t.Cleanup(func() { sweepAfterDecide = nil })
	k, x, err := sweepRuns(context.Background(), ".factory", sweepOpts{})
	if err == nil || len(k) != 0 || len(x) != 0 {
		t.Fatal(k, x, err)
	}
	for _, r := range []string{"r1", "r-stale"} {
		if _, err := os.Stat(filepath.Join(".factory", "runs", r, "pgid")); err != nil {
			t.Fatal(r, err)
		}
	}
	// events already emitted stay (the store does not roll back); files and kills must not happen
	if !worker.GroupAlive(live) {
		t.Fatal("group killed after failed mutate")
	}
}

func TestSweepRunsCancelledDoesNothing(t *testing.T) {
	parallelSetup(t, 0, 1, "0")
	claimTask(t, "c1", "r1")
	dead := orphan(t, "r1")
	worker.KillGroup(dead)
	waitDead(dead)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	k, x, err := sweepRuns(ctx, ".factory", sweepOpts{Gates: true})
	if err != nil || len(k) != 0 || len(x) != 0 || len(expiredEvents(t)) != 0 {
		t.Fatal(k, x, err)
	}
	if _, err := os.Stat(filepath.Join(".factory", "runs", "r1", "pgid")); err != nil {
		t.Fatal("pgid removed")
	}
}

// max_workers 1 runs the worker inline, settled before the next tick's sweep: no claim_expired.
func TestDaemonSweepInlineRunNotExpired(t *testing.T) {
	parallelSetup(t, 1, 1, "0")
	for range 2 {
		if c, out, e := run(t, nil, "daemon", "--once"); c != 0 {
			t.Fatal(out, e)
		}
	}
	if len(expiredEvents(t)) != 0 {
		t.Fatal("inline run expired")
	}
}

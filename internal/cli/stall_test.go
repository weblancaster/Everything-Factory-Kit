package cli

import (
	"context"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// stallSetup applies a config with one role per way a worker can be spawned: pi (streaming
// NDJSON), hermes (text mode) and a custom command.
func stallSetup(t *testing.T, limits string) {
	t.Helper()
	workSetup(t, "")
	Register("next", Next(effect.NewRegistry()))
	writeCfg(t, limits+"roles:\n"+
		"  engineer: {harness: pi, model: m/x, env_allow: [PATH, HOME]}\n"+
		"  texty: {harness: hermes, model: m/x, env_allow: [PATH, HOME]}\n"+
		"  scripted: {command: 'true', env_allow: [PATH]}\n")
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

// spyRun replaces worker.Run: it records each Spec and returns res without starting a process.
func spyRun(t *testing.T, res worker.Result) *[]worker.Spec {
	t.Helper()
	var specs []worker.Spec
	old := workerRunHook
	workerRunHook = func(_ context.Context, s worker.Spec) (worker.Result, error) {
		specs = append(specs, s)
		return res, nil
	}
	t.Cleanup(func() { workerRunHook = old })
	return &specs
}

// StallTimeout reaches the worker only for a streaming NDJSON harness (AC: NDJSON-only scoping).
func TestStallTimeoutOnlyForNDJSONHarness(t *testing.T) {
	stallSetup(t, "limits: {worker_stall_timeout: 7m}\n")
	fakePi(t, "x", 0)
	specs := spyRun(t, worker.Result{})
	for _, role := range []string{"engineer", "texty", "scripted"} {
		queueRole(t, role, "t-"+role)
		if c, out, e := run(t, nil, "next", "--role", role); c != 0 {
			t.Fatalf("%s: %d %s %s", role, c, out, e)
		}
	}
	if len(*specs) != 3 {
		t.Fatalf("got %d runs, want 3", len(*specs))
	}
	want := []struct {
		ndjson bool
		stall  time.Duration
	}{{true, 7 * time.Minute}, {false, 0}, {false, 0}}
	for i, w := range want {
		if s := (*specs)[i]; s.NDJSON != w.ndjson || s.StallTimeout != w.stall {
			t.Errorf("run %d: NDJSON=%v StallTimeout=%s, want %v %s", i, s.NDJSON, s.StallTimeout, w.ndjson, w.stall)
		}
	}
}

// Unset limits.worker_stall_timeout disables the watchdog, even for a streaming harness.
func TestStallTimeoutDisabledByDefault(t *testing.T) {
	stallSetup(t, "")
	fakePi(t, "x", 0)
	specs := spyRun(t, worker.Result{})
	queue(t, "t1")
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if len(*specs) != 1 || (*specs)[0].StallTimeout != 0 {
		t.Fatalf("specs = %+v", *specs)
	}
}

// Two stalls in a row: the first requeues (one automatic retry), the second blocks; a stall never
// loops forever, and the attempt is the same budget as NO_RESULT.
func TestSettleStalledRetriesOnceThenBlocks(t *testing.T) {
	stallSetup(t, "limits: {worker_stall_timeout: 1m}\n")
	fakePi(t, "x", 0)
	spyRun(t, worker.Result{Code: 137, Stalled: true})
	queue(t, "t1")
	if m := nextSettle(t); m["status"] != "queued" {
		t.Fatalf("first stall: %v", m)
	}
	if tk := boardNow(t).Tasks["t1"]; tk.Status != board.StatusQueued || tk.LastError != "WORKER_STALLED" || tk.NoResultCount != 1 {
		t.Fatalf("after first stall: %+v", tk)
	}
	if m := nextSettle(t); m["status"] != "blocked" {
		t.Fatalf("second stall: %v", m)
	}
	if tk := boardNow(t).Tasks["t1"]; tk.Status != board.StatusBlocked || tk.LastError != "WORKER_STALLED" || tk.NoResultCount != 2 {
		t.Fatalf("after second stall: %+v", tk)
	}
}

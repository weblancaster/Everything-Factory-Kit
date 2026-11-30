package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

func TestStopServiceStopsFactorySlice(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		calls := fakeServices(t, goos)
		root := newRepo(t, t.TempDir(), "api")
		sp, err := serviceFor(filepath.Join(root, ".factory"), root)
		if err != nil {
			t.Fatal(err)
		}
		if err := stopService(sp); err != nil {
			t.Fatal(err)
		}
		all := strings.Join(*calls, "\n")
		slice := "systemctl --user stop efk-" + sp.Label + ".slice"
		if goos == "darwin" {
			if strings.Contains(all, ".slice") {
				t.Fatalf("launchd has no slices: %s", all)
			}
			continue
		}
		disable, stop := strings.Index(all, "systemctl --user disable --now "+sp.Label+".service"), strings.Index(all, slice)
		if disable < 0 || stop < disable {
			t.Fatalf("want the daemon disabled, then its slice stopped:\n%s", all)
		}
	}
}

func TestWorkerGetsMemoryScope(t *testing.T) {
	stallSetup(t, "limits: {worker_memory_max: 512M}\n")
	specs := spyRun(t, worker.Result{})
	queueRole(t, "scripted", "t1")
	if c, out, e := run(t, nil, "next", "--role", "scripted"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	s := (*specs)[0]
	if s.MemoryMax != 512<<20 || !strings.HasPrefix(s.ScopeName, "efk-r-") || !strings.Contains(s.ScopeName, "-worker-") {
		t.Fatalf("%+v", s)
	}
	if runtime.GOOS == "linux" && (!strings.HasPrefix(s.SliceName, "efk-dev.efk.daemon.") || !strings.HasSuffix(s.SliceName, ".slice")) {
		t.Fatalf("slice %q", s.SliceName)
	}
	// Without the limit nothing is scoped.
	stallSetup(t, "")
	specs = spyRun(t, worker.Result{})
	queueRole(t, "scripted", "t2")
	if c, out, e := run(t, nil, "next", "--role", "scripted"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if s := (*specs)[0]; s.MemoryMax != 0 || s.ScopeName != "" || s.SliceName != "" {
		t.Fatalf("%+v", s)
	}
}

// A worker killed for memory blocks its task: no requeue, no attempt spent.
func TestWorkerOOMBlocksClaimedTask(t *testing.T) {
	stallSetup(t, "limits: {worker_memory_max: 512M}\n")
	spyRun(t, worker.Result{Code: 137, OOM: true})
	queue(t, "t1")
	m := nextSettle(t)
	if m["status"] != "blocked" {
		t.Fatalf("%v", m)
	}
	tk := boardNow(t).Tasks["t1"]
	if tk.Status != board.StatusBlocked || tk.LastError != "WORKER_OOM" || tk.NoResultCount != 0 || tk.Attempt != 1 {
		t.Fatalf("%+v", tk)
	}
	if n := typedEvents(t, "requeued", "claim_expired"); n != 0 {
		t.Fatalf("%d requeue/expiry events", n)
	}
	if d := lastData(t, "blocked"); d.ErrorCode != "WORKER_OOM" || !strings.Contains(d.Message, "limits.worker_memory_max") {
		t.Fatalf("%+v", d)
	}
	// Even a worker that wrote a result before dying is blocked, not submitted.
	if c, _, e := run(t, nil, "unblock", "t1"); c != 0 {
		t.Fatal(e)
	}
	if tk := boardNow(t).Tasks["t1"]; tk.Status != board.StatusQueued {
		t.Fatalf("unblock: %+v", tk)
	}
}

// A run that cannot be confined is blocked before next returns its error; the sweep then has no
// claim to expire, so WORKER_GONE is never recorded for it.
func TestSpawnCgroupUnavailableBlocksAndSweepStaysQuiet(t *testing.T) {
	stallSetup(t, "limits: {worker_memory_max: 512M}\n")
	old := workerRunHook
	t.Cleanup(func() { workerRunHook = old })
	workerRunHook = func(_ context.Context, s worker.Spec) (worker.Result, error) {
		if s.OnStart != nil {
			s.OnStart(1 << 22) // a recorded pgid that is not alive
		}
		return worker.Result{}, efkerr.New("CGROUP_UNAVAILABLE", "cannot confine the run: systemd-run not found")
	}
	queue(t, "t1")
	c, _, e := run(t, nil, "next", "--role", "engineer", "--settle")
	if c == 0 || !strings.Contains(e, "CGROUP_UNAVAILABLE") {
		t.Fatalf("%d %s", c, e)
	}
	tk := boardNow(t).Tasks["t1"]
	if tk.Status != board.StatusBlocked || tk.LastError != "CGROUP_UNAVAILABLE" {
		t.Fatalf("%+v", tk)
	}
	if d := lastData(t, "blocked"); d.ErrorCode != "CGROUP_UNAVAILABLE" || !strings.Contains(d.Message, "efk unblock t1") {
		t.Fatalf("%+v", d)
	}
	// Plant the pgid file a crashed efk would have left, then sweep.
	runDir := filepath.Join(".factory", "runs", tk.RunID)
	if err := os.MkdirAll(runDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(runDir, "pgid"), worker.PgidRecord(1<<22), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, expired, err := sweepRuns(context.Background(), ".factory", sweepOpts{}); err != nil || len(expired) != 0 {
		t.Fatalf("expired %v %v", expired, err)
	}
	if n := typedEvents(t, "claim_expired"); n != 0 {
		t.Fatal("the sweep recorded WORKER_GONE for a blocked task")
	}
	if tk := boardNow(t).Tasks["t1"]; tk.Status != board.StatusBlocked || tk.LastError != "CGROUP_UNAVAILABLE" {
		t.Fatalf("after sweep: %+v", tk)
	}
}

// gateHook answers each gate.Run by call order and records every Spec.
func gateHook(t *testing.T, answer func(call int, s gate.Spec) (gate.Result, error)) *[]gate.Spec {
	t.Helper()
	var specs []gate.Spec
	old := gateRunHook
	t.Cleanup(func() { gateRunHook = old })
	gateRunHook = func(_ context.Context, s gate.Spec) (gate.Result, error) {
		specs = append(specs, s)
		if s.Log != nil {
			_, _ = io.WriteString(s.Log, "== gate test\nkilled\n") // what a real run would have logged
		}
		return answer(len(specs)-1, s)
	}
	return &specs
}

const gateLimitCfg = "gates:\n  commands:\n    test: \"true\"\nlimits: {gate_memory_max: 512M}\n"

func TestVerifyGateOOMBlocks(t *testing.T) {
	workSetup(t, gateLimitCfg)
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	specs := gateHook(t, func(int, gate.Spec) (gate.Result, error) {
		return gate.Result{OOM: true, Failed: []string{"test"}, Codes: map[string]int{"test": 137}}, nil
	})
	c, _, e := run(t, nil, "verify", "t1")
	if c == 0 || !strings.Contains(e, "GATE_OOM") {
		t.Fatalf("%d %s", c, e)
	}
	tk := task(t, "t1")
	d := lastData(t, "blocked")
	if tk.Status != board.StatusBlocked || tk.LastError != "GATE_OOM" || d.ErrorCode != "GATE_OOM" || d.GateCodes["test"] != 137 || d.GateLogSHA256 == "" {
		t.Fatalf("%+v %+v", tk, d)
	}
	if typedEvents(t, "verified_pass", "verified_fail") != 0 {
		t.Fatal("a verdict was recorded")
	}
	s := (*specs)[0]
	if s.MemoryMax != 512<<20 || s.RunID != "r1" || s.UnitLabel != "task" {
		t.Fatalf("%+v", s)
	}
}

func TestVerifyBaselineAndTaskUseDistinctUnitLabels(t *testing.T) {
	workSetup(t, gateLimitCfg)
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	specs := gateHook(t, func(int, gate.Spec) (gate.Result, error) {
		return gate.Result{Codes: map[string]int{"test": 0}}, nil
	})
	if c, out, e := run(t, nil, "verify", "t1", "--base-dir", t.TempDir()); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if len(*specs) != 2 {
		t.Fatalf("%d gate runs", len(*specs))
	}
	base, tsk := (*specs)[0], (*specs)[1]
	if base.RunID != "r1" || tsk.RunID != "r1" || base.UnitLabel != "base" || tsk.UnitLabel != "task" {
		t.Fatalf("%+v / %+v", base, tsk)
	}
	// Whatever the commands and nonces, the two calls cannot name the same unit.
	if gate.UnitName(base.RunID, base.UnitLabel, 0, "00000000") == gate.UnitName(tsk.RunID, tsk.UnitLabel, 0, "00000000") {
		t.Fatal("baseline and task share a unit name")
	}
}

func TestVerifyBaselineOOMBlocks(t *testing.T) {
	workSetup(t, gateLimitCfg)
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	gateHook(t, func(call int, _ gate.Spec) (gate.Result, error) {
		return gate.Result{OOM: true, Failed: []string{"test"}, Codes: map[string]int{"test": 137}}, nil
	})
	if c, _, e := run(t, nil, "verify", "t1", "--base-dir", t.TempDir()); c == 0 || !strings.Contains(e, "GATE_OOM") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusBlocked || tk.LastError != "GATE_OOM" {
		t.Fatalf("%+v", tk)
	}
}

func TestVerifyCgroupUnavailableBlocks(t *testing.T) {
	workSetup(t, gateLimitCfg)
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	gateHook(t, func(int, gate.Spec) (gate.Result, error) {
		return gate.Result{}, efkerr.New("CGROUP_UNAVAILABLE", "cannot confine the run")
	})
	c, _, e := run(t, nil, "verify", "t1")
	if c == 0 || !strings.Contains(e, "CGROUP_UNAVAILABLE") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusBlocked || tk.LastError != "CGROUP_UNAVAILABLE" {
		t.Fatalf("a task left %s would be re-verified forever: %+v", tk.Status, tk)
	}
}

// The whole path, no hooks: a host without systemd-run on PATH cannot confine the gate, so verify
// blocks instead of running it uncapped.
func TestVerifyWithoutSystemdRunBlocksForReal(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("scopes are Linux-only")
	}
	workSetup(t, gateLimitCfg)
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	git, err := execLook("git")
	if err != nil {
		t.Skip(err)
	}
	bin := t.TempDir()
	if err := os.Symlink(git, filepath.Join(bin, "git")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "CGROUP_UNAVAILABLE") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusBlocked || tk.LastError != "CGROUP_UNAVAILABLE" {
		t.Fatalf("%+v", tk)
	}
}

func TestVerifyFolderGateOOMBlocks(t *testing.T) {
	folderFactory(t, folderWorker, "test -s out.txt", "limits: {gate_memory_max: 512M}\n")
	specs := gateHook(t, func(int, gate.Spec) (gate.Result, error) {
		return gate.Result{OOM: true, Failed: []string{"test"}, Codes: map[string]int{"test": 137}}, nil
	})
	id := addWorkflowTask(t, "w", "scan")
	daemonOnce(t) // produce
	if c, _, e := run(t, nil, "verify", id); c == 0 || !strings.Contains(e, "GATE_OOM") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, id); tk.Status != board.StatusBlocked || tk.LastError != "GATE_OOM" {
		t.Fatalf("%+v", tk)
	}
	if s := (*specs)[0]; s.MemoryMax != 512<<20 || s.UnitLabel != "folder" {
		t.Fatalf("%+v", s)
	}
}

// Shadow tasks are not on the board: a capped shadow gate gets the limit, and an OOM or an
// unconfinable gate is one failed side with no board event.
func TestImproveShadowGatesHonourGateMemoryMax(t *testing.T) {
	for name, answer := range map[string]func(gate.Spec) (gate.Result, error){
		"oom":         func(gate.Spec) (gate.Result, error) { return gate.Result{OOM: true, Failed: []string{"test"}}, nil },
		"unavailable": func(gate.Spec) (gate.Result, error) { return gate.Result{}, efkerr.New("CGROUP_UNAVAILABLE", "no") },
	} {
		t.Run(name, func(t *testing.T) {
			improveSetup(t, "limits: {gate_memory_max: 512M}\n")
			specs := gateHook(t, func(_ int, s gate.Spec) (gate.Result, error) {
				if s.UnitLabel == "shadow-A" {
					return answer(s)
				}
				return gate.Result{Codes: map[string]int{"test": 0}}, nil
			})
			if c, _, e := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"PROMPT-GOOD: add tests first."}`)); c != 0 {
				t.Fatal(e)
			}
			before := typedEvents(t, "blocked", "claim_expired", "requeued")
			if c, out, e := run(t, nil, "improve", "run"); c != 0 {
				t.Fatalf("%s %s", out, e)
			}
			if len(*specs) == 0 {
				t.Fatal("no shadow gate ran")
			}
			labels := map[string]bool{}
			for _, s := range *specs {
				labels[s.UnitLabel] = true
				if s.MemoryMax != 512<<20 || !strings.HasPrefix(s.RunID, "shadow-") || s.Dir == "" {
					t.Fatalf("%+v", s)
				}
			}
			if !labels["shadow-A"] || !labels["shadow-B"] {
				t.Fatalf("labels %v", labels)
			}
			if after := typedEvents(t, "blocked", "claim_expired", "requeued"); after != before {
				t.Fatal("a shadow gate wrote a board event")
			}
			// Side A failed its gate; B did not: exactly one failure across the pair, per task.
			var evals int
			_ = store.Open(".factory", store.Options{}).Tail(context.Background(), 0, func(e eventlog.Event) error {
				var d eventlog.CandidateData
				if e.Type == "eval_recorded" && json.Unmarshal(e.Data, &d) == nil && strings.HasPrefix(d.Metric, "fail:") {
					evals++
					if d.Score+d.Baseline != 1 {
						t.Errorf("%s: failures %v + %v, want 1", d.Metric, d.Score, d.Baseline)
					}
				}
				return nil
			})
			if evals == 0 {
				t.Fatal("no fail metric recorded")
			}
		})
	}
}

func execLook(n string) (string, error) {
	for _, d := range filepath.SplitList(os.Getenv("PATH")) {
		p := filepath.Join(d, n)
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p, nil
		}
	}
	return "", errors.New(n + " not on PATH")
}

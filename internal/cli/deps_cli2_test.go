package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// plannerDepScript writes a plan whose task a depends on DEP (replaced per test).
const plannerDepScript = `#!/bin/sh
printf 'id: hello\n## a: Write out.txt\ndepends_on: DEP\nCreate out.txt.\n' > "$1/plan.md"
echo '{"summary":"planned","artifacts":["plan.md"]}' > "$2/result.json"
`

func askHello(t *testing.T, dep string) {
	t.Helper()
	plannerSetup(t, strings.ReplaceAll(plannerDepScript, "DEP", dep))
	fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/5; fi; exit 0`)
	queue(t, "o.a")
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
		t.Fatal(out, e)
	}
}

// AC-T10 (planner ingest): a planner plan with an unknown cross-plan dependency is rejected.
func TestPlannerIngestRejectsUnknownDep(t *testing.T) {
	askHello(t, "o.nope")
	daemonTicks(t, 2)
	if tk := task(t, "ask-hello.plan"); tk.LastError != "PLAN_INVALID" {
		t.Fatalf("%+v", tk)
	}
	if boardOf(t).Plans["hello"] != nil {
		t.Fatal("plan with unknown dep was added")
	}
}

// AC-T11 (planner approve), AC-T10 (approve re-check), AC-T12 (reject is not dep-checked).
func TestPlannerApproveDepsAndReject(t *testing.T) {
	askHello(t, "o.a")
	daemonTicks(t, 2)
	if p := boardOf(t).Plans["hello"]; p == nil || p.Status != "draft" {
		t.Fatalf("%+v", p)
	}
	// The dependency is cancelled after the draft was ingested: approve re-checks and refuses.
	emitT(t, em("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "o.a"}}))
	before := len(events(t))
	if c, _, e := run(t, nil, "plan", "approve", "hello", "--confirm", token(t, "plan:hello")); c == 0 || !strings.Contains(e, "PLAN_INVALID") {
		t.Fatalf("%d %s", c, e)
	}
	if len(events(t)) != before || boardOf(t).Tasks["hello.a"] != nil {
		t.Fatal("refused approve wrote events or queued tasks")
	}
	if c, out, e := run(t, nil, "plan", "reject", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	if boardOf(t).Plans["hello"].Status != "rejected" {
		t.Fatal("not rejected")
	}
}

func TestPlannerApproveCarriesDependsOn(t *testing.T) {
	askHello(t, "o.a")
	daemonTicks(t, 2)
	if c, out, e := run(t, nil, "plan", "approve", "hello", "--confirm", token(t, "plan:hello")); c != 0 {
		t.Fatal(out, e)
	}
	if got := task(t, "hello.a").DependsOn; len(got) != 1 || got[0] != "o.a" {
		t.Fatalf("hello.a DependsOn %v", got)
	}
}

// AC-T11 (review PASS): tasks queued by a PASS review carry their DependsOn.
// AC-T10 (stage): a PLAN_REVIEW task is not a valid dependency target.
func TestReviewPassCarriesDependsOnAndStageTarget(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	_ = os.WriteFile("g1.md", []byte("id: g1\n## a: Write out.txt\nx\n## b: Second\ndepends_on: a\ny\n"), 0o644)
	if c, out, e := run(t, nil, "plan", "add", "g1.md"); c != 0 {
		t.Fatal(out, e)
	}
	_ = os.WriteFile("q.md", []byte("id: q\n## a: A\ndepends_on: g1.plan-review\n"), 0o644)
	if c, _, e := run(t, nil, "plan", "add", "q.md"); c == 0 || !strings.Contains(e, "not a producer task") {
		t.Fatalf("%d %s", c, e)
	}
	daemonTicks(t, 2)
	if got := task(t, "g1.b").DependsOn; len(got) != 1 || got[0] != "g1.a" {
		t.Fatalf("g1.b DependsOn %v", got)
	}
}

// AC-T6: once the dependency is really released, `efk next` claims the dependent.
func TestNextClaimsDependentAfterRelease(t *testing.T) {
	workSetup(t, "")
	Register("next", Next(nil))
	queueDep(t, "p.b", "p.a")
	releasedDep(t, "p.a", "main")
	c, out, e := run(t, nil, "next", "--role", "engineer", "--task", "p.b")
	if c != 0 || !strings.Contains(out, `"task_id":"p.b"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if tk := task(t, "p.b"); tk.Status == board.StatusQueued || tk.Attempt != 1 {
		t.Fatalf("%+v", tk)
	}
}

// AC-T19: a legacy dependency (no recorded base) under one applied base builds on that base.
func TestDaemonLegacyDepOneBaseUsed(t *testing.T) {
	daemonSetup(t, "AUTO")
	fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/5; fi; exit 0`)
	gitT(t, "push", "-q", "origin", "HEAD:main")
	tip := gitT(t, "rev-parse", "HEAD")
	releasedDep(t, "x.a", "")
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "x.b", Role: "engineer", DependsOn: []string{"x.a"}}))
	if c, out, e := run(t, nil, "daemon", "--once"); c != 0 {
		t.Fatal(out, e)
	}
	if tk := task(t, "x.b"); tk.Status == board.StatusBlockedHuman || tk.Status == board.StatusQueued {
		t.Fatalf("%+v", tk)
	}
	if got := gitT(t, "-C", filepath.Join(".worktrees", "x.b"), "merge-base", "HEAD", tip); got != tip {
		t.Fatalf("not built on origin/main: %s", got)
	}
}

// AC-T19 (plan add): a legacy released dependency under several bases is rejected at add.
func TestPlanAddLegacyDepSeveralBasesRejected(t *testing.T) {
	daemonSetup(t, "AUTO")
	releasedDep(t, "o.legacy", "")
	reapply(t, "base_branches: [main]", "base_branches: [main, dev]")
	_ = os.WriteFile("q.md", []byte("id: q\ntier: AUTO\n## a: A\ndepends_on: o.legacy\n"), 0o644)
	before := len(events(t))
	if c, _, e := run(t, nil, "plan", "add", "q.md"); c == 0 || !strings.Contains(e, "released before the board recorded its base") {
		t.Fatalf("%d %s", c, e)
	}
	if len(events(t)) != before {
		t.Fatal("rejected plan wrote events")
	}
}

// AC-T20: DEPENDENCY_BASE_MISMATCH at release parks the task and creates no PR.
func TestReleaseDependentBaseMismatchParks(t *testing.T) {
	releaseDependentSetup(t, "[main, dev]")
	releasedDep(t, "d0", "main")
	releasedDep(t, "d1", "dev")
	emitT(t,
		em("task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer", Tier: "AUTO", DependsOn: []string{"d0", "d1"}}),
	)
	verifyQueued(t)
	rec := fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/42; fi; exit 0`)
	if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "DEPENDENCY_BASE_MISMATCH") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusBlockedHuman || tk.LastError != "DEPENDENCY_BASE_MISMATCH" {
		t.Fatalf("%+v", tk)
	}
	if r, _ := os.ReadFile(rec); strings.Contains(string(r), "create\n") {
		t.Fatal("PR created: " + string(r))
	}
}

// AC-T22: after FETCH_FAILED the same daemon's next tick, with origin reachable again, builds the
// task (a failed fetch is not remembered in the skip list).
func TestDaemonFetchFailedRetriesNextTick(t *testing.T) {
	reg, remote := daemonSetup(t, "AUTO")
	fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/5; fi; exit 0`)
	gitT(t, "push", "-q", "origin", "HEAD:main")
	releasedDep(t, "x.a", "main")
	gitT(t, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "missing"))
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "x.b", Role: "engineer", DependsOn: []string{"x.a"}}))
	var buf bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &buf, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	tick := func() {
		if err := d.tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		d.wg.Wait()
	}
	tick()
	if tk := task(t, "x.b"); tk.Status != board.StatusQueued || !strings.Contains(buf.String(), "FETCH_FAILED") {
		t.Fatalf("%+v\n%s", tk, buf.String())
	}
	gitT(t, "remote", "set-url", "origin", remote)
	tick()
	if tk := task(t, "x.b"); tk.Status == board.StatusQueued || tk.Attempt != 1 {
		t.Fatalf("not retried: %+v\n%s", tk, buf.String())
	}
}

// AC-T10/T19 (planner ingest): each invalid cross-plan dependency fails the planning task with
// PLAN_INVALID and adds no plan; a stage-less producer role is accepted.
func TestPlannerIngestDepRules(t *testing.T) {
	for name, tc := range map[string]struct {
		dep  string
		seed func(t *testing.T)
		ok   bool
	}{
		"cancelled":  {"o.gone", func(t *testing.T) { queue(t, "o.gone"); cancelled(t, "o.gone") }, false},
		"plan stage": {"ask-x.plan", func(t *testing.T) { queueRole(t, "planner", "ask-x.plan") }, false},
		"legacy 2 bases": {"o.legacy", func(t *testing.T) {
			releasedDep(t, "o.legacy", "")
			reapply(t, "base_branches: [main]", "base_branches: [main, dev]")
		}, false},
		"stage-less role": {"o.free", func(t *testing.T) { addFreeRole(t); queueRole(t, "free", "o.free") }, true},
	} {
		t.Run(name, func(t *testing.T) {
			plannerSetup(t, strings.ReplaceAll(plannerDepScript, "DEP", tc.dep))
			fakeGHBin(t, `exit 0`)
			tc.seed(t)
			if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
				t.Fatal(out, e)
			}
			daemonTicks(t, 2)
			p := boardOf(t).Plans["hello"]
			if tc.ok != (p != nil) {
				t.Fatalf("plan added=%v, want %v; planner task %+v", p != nil, tc.ok, task(t, "ask-hello.plan"))
			}
			if !tc.ok && task(t, "ask-hello.plan").LastError != "PLAN_INVALID" {
				t.Fatalf("%+v", task(t, "ask-hello.plan"))
			}
		})
	}
}

// AC-T10/T19 (plan approve): approve re-checks deps against the board at approval time.
func TestPlannerApproveRechecksDeps(t *testing.T) {
	for name, change := range map[string]func(t *testing.T){
		"legacy now 2 bases": func(t *testing.T) { reapply(t, "base_branches: [main]", "base_branches: [main, dev]") },
	} {
		t.Run(name, func(t *testing.T) {
			plannerSetup(t, strings.ReplaceAll(plannerDepScript, "DEP", "o.legacy"))
			fakeGHBin(t, `exit 0`)
			releasedDep(t, "o.legacy", "")
			if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
				t.Fatal(out, e)
			}
			daemonTicks(t, 2)
			if p := boardOf(t).Plans["hello"]; p == nil || p.Status != "draft" {
				t.Fatalf("%+v", p)
			}
			change(t)
			if c, _, e := run(t, nil, "plan", "approve", "hello", "--confirm", token(t, "plan:hello")); c == 0 || !strings.Contains(e, "PLAN_INVALID") {
				t.Fatalf("%d %s", c, e)
			}
		})
	}
}

func cancelled(t *testing.T, id string) {
	t.Helper()
	emitT(t, em("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id}}))
}

// addFreeRole applies a role with no stage (a producer by default).
func addFreeRole(t *testing.T) {
	t.Helper()
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(cfg), "roles:\n", "roles:\n  free: {command: \"true\"}\n", 1)), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

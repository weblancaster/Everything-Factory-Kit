package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// emitT appends events in one write as the system actor.
func emitT(t *testing.T, evs ...func(tx *store.Tx) error) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		for _, f := range evs {
			if err := f(tx); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func em(typ string, data any) func(tx *store.Tx) error {
	return func(tx *store.Tx) error { _, err := tx.Emit(typ, data); return err }
}

// releasedDep records task id as merged into base ("" = a legacy release with no recorded base).
func releasedDep(t *testing.T, id, base string) {
	t.Helper()
	ref := eventlog.TaskRef{TaskID: id, RunID: "r-" + id}
	emitT(t,
		em("task_queued", eventlog.TaskRef{TaskID: id, Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: ref}),
		em("submitted", eventlog.RunData{TaskRef: ref}),
		em("verified_pass", eventlog.RunData{TaskRef: ref}),
		em("effect_proposed", eventlog.EffectData{EffectID: "merge-" + id, Kind: MergeKind, TaskRef: eventlog.TaskRef{TaskID: id}, Base: base}),
		em("effect_executed", eventlog.EffectData{EffectID: "merge-" + id, Kind: MergeKind, TaskRef: eventlog.TaskRef{TaskID: id}}),
	)
	if tk := task(t, id); tk.Status != board.StatusReleased || tk.ReleasedBase != base {
		t.Fatalf("seed %s: %+v", id, tk)
	}
}

func reapply(t *testing.T, from, to string) {
	t.Helper()
	b, _ := os.ReadFile(".factory/efk.yaml")
	if !strings.Contains(string(b), from) {
		t.Fatalf("config has no %q", from)
	}
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(b), from, to, 1)), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

func noWorktree(t *testing.T, id string) {
	t.Helper()
	if _, err := os.Stat(filepath.Join(".worktrees", id)); err == nil {
		t.Fatalf("worktree for %s was created", id)
	}
}

// AC-T13: a dependent's worktree starts at origin/<ReleasedBase> after a fetch, not at local HEAD.
func TestDaemonDependentWorktreeFromOriginBase(t *testing.T) {
	_, remote := daemonSetup(t, "AUTO")
	fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/5; fi; exit 0`)
	local := gitT(t, "rev-parse", "HEAD")
	gitT(t, "commit", "-q", "--allow-empty", "-m", "merged upstream")
	tip := gitT(t, "rev-parse", "HEAD")
	gitT(t, "push", "-q", "origin", "HEAD:main")
	gitT(t, "reset", "-q", "--hard", local) // local HEAD lags origin, like a squash merge on GitHub
	if gitT(t, "--git-dir", remote, "rev-parse", "main") != tip {
		t.Fatal("remote not seeded")
	}
	releasedDep(t, "x.a", "main")
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "x.b", Role: "engineer", DependsOn: []string{"x.a"}}))
	if c, out, e := run(t, nil, "daemon", "--once"); c != 0 {
		t.Fatal(out, e)
	}
	ws := filepath.Join(".worktrees", "x.b")
	if got := gitT(t, "-C", ws, "rev-parse", "HEAD^"); got != tip {
		t.Fatalf("dependent started at %s, want origin/main %s (local %s)", got, tip, local)
	}
}

// AC-T14: dependencies merged into different bases block the dependent before any worktree.
func TestDaemonDependencyBaseMismatchBlocks(t *testing.T) {
	daemonSetup(t, "AUTO")
	fakeGHBin(t, `exit 0`)
	releasedDep(t, "x.a", "main")
	releasedDep(t, "x.c", "dev")
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "x.b", Role: "engineer", DependsOn: []string{"x.a", "x.c"}}))
	_, _, _ = run(t, nil, "daemon", "--once")
	if tk := task(t, "x.b"); tk.Status != board.StatusBlockedHuman || tk.LastError != "DEPENDENCY_BASE_MISMATCH" {
		t.Fatalf("%+v", tk)
	}
	noWorktree(t, "x.b")
}

// AC-T19 (daemon): a legacy dep with no recorded base and several applied bases blocks the dependent.
func TestDaemonLegacyDepSeveralBasesBlocks(t *testing.T) {
	daemonSetup(t, "AUTO")
	fakeGHBin(t, `exit 0`)
	releasedDep(t, "x.a", "")
	reapply(t, "base_branches: [main]", "base_branches: [main, dev]")
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "x.b", Role: "engineer", DependsOn: []string{"x.a"}}))
	_, _, _ = run(t, nil, "daemon", "--once")
	if tk := task(t, "x.b"); tk.Status != board.StatusBlockedHuman || tk.LastError != "DEPENDENCY_BASE_UNKNOWN" {
		t.Fatalf("%+v", tk)
	}
	noWorktree(t, "x.b")
}

// AC-T18 (empty list): with no applied base branches a dependent blocks before worktree or fetch.
func TestDaemonEmptyBaseListBlocksDependent(t *testing.T) {
	daemonSetup(t, "AUTO")
	fakeGHBin(t, `exit 0`)
	releasedDep(t, "x.a", "main")
	reapply(t, "base_branches: [main]", "base_branches: []")
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "x.b", Role: "engineer", DependsOn: []string{"x.a"}}))
	_, _, _ = run(t, nil, "daemon", "--once")
	if tk := task(t, "x.b"); tk.Status != board.StatusBlockedHuman || tk.LastError != "BASE_NOT_ALLOWED" {
		t.Fatalf("%+v", tk)
	}
	noWorktree(t, "x.b")
}

// AC-T22: a failed fetch is retryable: the task stays queued and the daemon does not skip it.
func TestDaemonFetchFailedStaysQueued(t *testing.T) {
	daemonSetup(t, "AUTO")
	fakeGHBin(t, `exit 0`)
	releasedDep(t, "x.a", "main")
	gitT(t, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "missing"))
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "x.b", Role: "engineer", DependsOn: []string{"x.a"}}))
	_, out, _ := run(t, nil, "daemon", "--once")
	if !strings.Contains(out, `"FETCH_FAILED"`) {
		t.Fatal(out)
	}
	if tk := task(t, "x.b"); tk.Status != board.StatusQueued {
		t.Fatalf("%+v", tk)
	}
	if !isChecksPending(efkerr.New("FETCH_FAILED", "x")) {
		t.Fatal("FETCH_FAILED not retryable: the daemon would skip the task")
	}
}

// AC-T22 (log), AC-T21: a held task logs `waiting` once across ticks; a cancelled dependency
// whose cascade never ran is reconciled by a tick, and a second tick emits nothing.
func TestDaemonWaitingOnceAndReconcile(t *testing.T) {
	reg, _ := daemonSetup(t, "AUTO")
	fakeGHBin(t, `exit 0`)
	emitT(t,
		em("task_queued", eventlog.TaskRef{TaskID: "x.a", Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "x.a", RunID: "r1"}}),
		em("task_queued", eventlog.TaskRef{TaskID: "x.b", Role: "engineer", DependsOn: []string{"x.a"}}),
	)
	var buf bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, checks: nil, out: &buf, skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	ctx := context.Background()
	for i := 0; i < 3; i++ {
		if err := d.tick(ctx); err != nil {
			t.Fatal(err)
		}
		d.wg.Wait()
	}
	n := 0
	for _, l := range strings.Split(buf.String(), "\n") {
		if strings.Contains(l, `"step":"waiting"`) && strings.Contains(l, `"task_id":"x.b"`) {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("waiting lines = %d, want 1:\n%s", n, buf.String())
	}
	// A cancel written without its cascade (crash between the two in an older binary).
	emitT(t, em("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "x.a", RunID: "r1"}}))
	if err := d.tick(ctx); err != nil {
		t.Fatal(err)
	}
	d.wg.Wait()
	if tk := task(t, "x.b"); tk.Status != board.StatusBlockedHuman || tk.LastError != "DEPENDENCY_CANCELLED" {
		t.Fatalf("%+v", tk)
	}
	before := len(events(t))
	if err := d.reconcileCascade(ctx); err != nil {
		t.Fatal(err)
	}
	if after := len(events(t)); after != before {
		t.Fatalf("reconcile not idempotent: %d -> %d events", before, after)
	}
}

// AC-T5: next --task on a held dependent refuses with DEPENDENCY_PENDING; the task stays queued.
func TestNextTaskDependencyPending(t *testing.T) {
	workSetup(t, "")
	Register("next", Next(effect.NewRegistry()))
	queue(t, "p.a")
	queueDep(t, "p.b", "p.a")
	if c, _, e := run(t, nil, "next", "--role", "engineer", "--task", "p.b"); c == 0 || !strings.Contains(e, "DEPENDENCY_PENDING") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "p.b"); tk.Status != board.StatusQueued {
		t.Fatalf("%+v", tk)
	}
}

// AC-T7: a cross-plan dependency holds the dependent until the other plan's task is released.
func TestCrossPlanDependencyHolds(t *testing.T) {
	workSetup(t, "")
	Register("next", Next(nil))
	ref := eventlog.TaskRef{TaskID: "other.a", RunID: "r-other.a"}
	emitT(t,
		em("task_queued", eventlog.TaskRef{TaskID: "other.a", Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: ref}),
		em("submitted", eventlog.RunData{TaskRef: ref}),
		em("verified_pass", eventlog.RunData{TaskRef: ref}),
		em("task_queued", eventlog.TaskRef{TaskID: "p.b", Role: "engineer", DependsOn: []string{"other.a"}}),
	)
	// verified_pass is not released: next has nothing to claim and p.b stays queued.
	_, out, _ := run(t, nil, "next", "--role", "engineer")
	if strings.Contains(out, `"task_id":"p.b"`) || task(t, "p.b").Status != board.StatusQueued {
		t.Fatalf("dependent claimed before release: %s", out)
	}
	emitT(t,
		em("effect_proposed", eventlog.EffectData{EffectID: "merge-other.a", Kind: MergeKind, TaskRef: eventlog.TaskRef{TaskID: "other.a"}, Base: "main"}),
		em("effect_executed", eventlog.EffectData{EffectID: "merge-other.a", Kind: MergeKind, TaskRef: eventlog.TaskRef{TaskID: "other.a"}}),
	)
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 || !strings.Contains(out, `"task_id":"p.b"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

// AC-T8: the cascade is written in the same mutation, immediately after task_cancelled, for both
// cancel paths; efk pending lists the dependent with the re-plan remedy.
// AC-T9: unblock refuses with no event; cancelling the dependent succeeds.
func TestCancelCascadeOrderPendingAndUnblock(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	queueDep(t, "p.b", "p.a")
	if c, _, e := run(t, nil, "cancel", "p.a"); c != 0 {
		t.Fatal(e)
	}
	evs := events(t)
	i := len(evs) - 1
	for ; i >= 0 && evs[i].Type != "task_cancelled"; i-- {
	}
	if i < 0 || i+1 >= len(evs) || evs[i+1].Type != "blocked_human" || !strings.Contains(string(evs[i+1].Data), `"task_id":"p.b"`) {
		t.Fatal("cascade is not the event right after task_cancelled")
	}
	_, out, _ := run(t, nil, "pending")
	if !strings.Contains(out, `"task:p.b"`) || !strings.Contains(out, "efk cancel it and re-plan") {
		t.Fatal(out)
	}
	before := len(events(t))
	if c, _, e := run(t, nil, "unblock", "p.b"); c == 0 || !strings.Contains(e, "DEPENDENCY_CANCELLED") {
		t.Fatalf("%d %s", c, e)
	}
	if len(events(t)) != before {
		t.Fatal("refused unblock wrote an event")
	}
	if c, _, e := run(t, nil, "cancel", "p.b"); c != 0 || task(t, "p.b").Status != board.StatusCancelled {
		t.Fatal(e)
	}
	// Plan-review cancel path.
	queue(t, "q.a")
	queueDep(t, "q.b", "q.a")
	qa := task(t, "q.a")
	if err := cancelTask(&cfgEnv{dir: ".factory"}, &qa, "TEST"); err != nil {
		t.Fatal(err)
	}
	evs = events(t)
	if n := len(evs); n < 2 || evs[n-2].Type != "task_cancelled" || evs[n-1].Type != "blocked_human" || !strings.Contains(string(evs[n-1].Data), `"task_id":"q.b"`) {
		t.Fatal("cancelTask: cascade is not the event right after task_cancelled")
	}
	if tk := task(t, "q.b"); tk.Status != board.StatusBlockedHuman || tk.LastError != "DEPENDENCY_CANCELLED" {
		t.Fatalf("%+v", tk)
	}
}

// AC-T3, AC-T10, AC-T11, AC-T23 (plan add): bad cross-plan deps are rejected with no event,
// DependsOn is carried onto queued tasks, and plan show lists waiting_on.
func TestPlanAddDependencyRules(t *testing.T) {
	daemonSetup(t, "AUTO")
	queue(t, "o.a")
	queue(t, "o.gone")
	if c, _, e := run(t, nil, "cancel", "o.gone"); c != 0 {
		t.Fatal(e)
	}
	cases := map[string]string{
		"unknown own":   "## a: A\ndepends_on: q.zz\n",
		"unknown other": "## a: A\ndepends_on: o.nope\n",
		"cancelled":     "## a: A\ndepends_on: o.gone\n",
	}
	for name, body := range cases {
		_ = os.WriteFile("q.md", []byte("id: q\ntier: AUTO\n"+body), 0o644)
		before := len(events(t))
		if c, _, e := run(t, nil, "plan", "add", "q.md"); c == 0 || !strings.Contains(e, "PLAN_INVALID") {
			t.Errorf("%s: %d %s", name, c, e)
		}
		if len(events(t)) != before {
			t.Errorf("%s: rejected plan wrote events", name)
		}
	}
	_ = os.WriteFile("q.md", []byte("id: q\ntier: AUTO\n## a: A\ndepends_on: o.a\n## b: B\ndepends_on: a\n"), 0o644)
	if c, out, e := run(t, nil, "plan", "add", "q.md"); c != 0 {
		t.Fatal(out, e)
	}
	if got := task(t, "q.b").DependsOn; len(got) != 1 || got[0] != "q.a" {
		t.Fatalf("q.b DependsOn %v", got)
	}
	if got := task(t, "q.a").DependsOn; len(got) != 1 || got[0] != "o.a" {
		t.Fatalf("q.a DependsOn %v", got)
	}
	_, out, _ := run(t, nil, "plan", "show", "q")
	var show struct {
		Dependencies map[string]struct {
			WaitingOn []string `json:"waiting_on"`
		} `json:"dependencies"`
	}
	if err := json.Unmarshal([]byte(out), &show); err != nil || len(show.Dependencies["b"].WaitingOn) != 1 || show.Dependencies["b"].WaitingOn[0] != "q.a" {
		t.Fatalf("%v %s", err, out)
	}
}

// AC-T10/T19 unit check of validateDeps: a role with no stage is a valid target; a legacy
// released dep is rejected only with several bases. Path coverage is in deps_cli2_test.go.
func TestValidateDepsRules(t *testing.T) {
	workSetup(t, "sdlc:\n  repos: [o/r]\n  base_branches: [main, dev]\n")
	releasedDep(t, "o.legacy", "")
	releasedDep(t, "o.new", "dev")
	ctx := context.Background()
	e := &cfgEnv{dir: ".factory"}
	_, applied, _, err := e.load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := e.store().Board(ctx)
	mk := func(dep string) plan.Plan {
		p, err := plan.Parse("q.md", []byte("id: q\n## a: A\ndepends_on: "+dep+"\n"), "engineer")
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	if err := validateDeps(b, mk("o.new"), applied); err != nil {
		t.Fatalf("stage-less producer rejected: %v", err)
	}
	if err := validateDeps(b, mk("o.legacy"), applied); err == nil || !strings.Contains(err.Error(), "PLAN_INVALID") {
		t.Fatalf("legacy dep under two bases accepted: %v", err)
	}
}

// AC-T15: the reviewer sees each task's depends_on line.
func TestReviewPlanTextShowsDependsOn(t *testing.T) {
	p, err := plan.Parse("q.md", []byte("id: q\n## a: A\n## b: B\ndepends_on: a, o.x\n"), "engineer")
	if err != nil {
		t.Fatal(err)
	}
	if got := reviewPlanText(p); !strings.Contains(got, "## b: B\ndepends_on: q.a, o.x\n") {
		t.Fatal(got)
	}
}

// releaseDependentSetup verifies dependent t1 (depends_on d0) on branch efk/t1 with a bare origin.
func releaseDependentSetup(t *testing.T, bases string) string {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n"+sdlcCfg+"  base_branches: "+bases+"\n")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("release", Release(reg, sdlc.PRGates{}))
	Register("pending", Pending(reg))
	remote := t.TempDir()
	gitT(t, "init", "-q", "--bare", remote)
	gitT(t, "remote", "add", "origin", remote)
	gitT(t, "checkout", "-q", "-b", "efk/t1")
	commitAll(t)
	return remote
}

func verifyDependent(t *testing.T) {
	t.Helper()
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer", Tier: "AUTO", DependsOn: []string{"d0"}}))
	verifyQueued(t)
}

// verifyQueued claims, submits and verifies the queued task t1 on branch efk/t1.
func verifyQueued(t *testing.T) {
	t.Helper()
	emitT(t,
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}, WorkerTokenSHA256: worker.TokenSHA("tok-1")}),
	)
	writeResult(t, "r1", `{"summary":"Add thing","branch":"efk/t1"}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
}

// AC-T17: a dependent's PR targets its dependencies' ReleasedBase; the merge base flows through the
// effect pipeline onto the board effect and the task's ReleasedBase.
func TestReleaseDependentPRBase(t *testing.T) {
	releaseDependentSetup(t, "[main, dev]")
	releasedDep(t, "d0", "dev")
	verifyDependent(t)
	if base, err := evidenceBaseT(t); err != nil || base != "dev" { // parity with the recorded --base
		t.Fatalf("evidenceBase %q %v", base, err)
	}
	rec := fakeGHBin(t, `if [ "$2" = view ]; then echo '{"baseRefName":"dev","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]}'; exit 0; fi
if [ "$2" = create ]; then echo https://github.com/o/r/pull/42; fi; exit 0`)
	if c, out, e := run(t, nil, "release", "t1"); c != 0 {
		t.Fatalf("%s %s", out, e)
	}
	r, _ := os.ReadFile(rec)
	if !strings.Contains(string(r), "create\n--repo\no/r\n--head\nefk/t1\n--base\ndev\n") {
		t.Fatal(string(r))
	}
	b := boardOf(t)
	if ef := b.Effects["merge-t1-a1"]; ef == nil || ef.Base != "dev" {
		t.Fatalf("merge effect %+v", ef)
	}
	if tk := b.Tasks["t1"]; tk.Status != board.StatusReleased || tk.ReleasedBase != "dev" {
		t.Fatalf("%+v", tk)
	}
}

// AC-T18, AC-T20: at release a dependent whose base is not allowed, unknown or mismatched moves to
// blocked_human with that code and no PR is created.
func TestReleaseDependentBaseErrorsPark(t *testing.T) {
	for name, tc := range map[string]struct{ bases, code string }{
		"not allowed": {"[main, dev]", "BASE_NOT_ALLOWED"},
		"unknown":     {"[main, dev]", "DEPENDENCY_BASE_UNKNOWN"},
	} {
		t.Run(name, func(t *testing.T) {
			releaseDependentSetup(t, tc.bases)
			if tc.code == "BASE_NOT_ALLOWED" {
				releasedDep(t, "d0", "old")
			} else {
				releasedDep(t, "d0", "")
			}
			verifyDependent(t)
			if base, err := evidenceBaseT(t); err == nil { // parity: errors where openPR parks
				t.Fatalf("evidenceBase %q, want error", base)
			}
			rec := fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/42; fi; exit 0`)
			if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, tc.code) {
				t.Fatalf("%d %s", c, e)
			}
			if tk := task(t, "t1"); tk.Status != board.StatusBlockedHuman || tk.LastError != tc.code {
				t.Fatalf("%+v", tk)
			}
			r, _ := os.ReadFile(rec)
			if strings.Contains(string(r), "create\n") {
				t.Fatal("PR created: " + string(r))
			}
		})
	}
}

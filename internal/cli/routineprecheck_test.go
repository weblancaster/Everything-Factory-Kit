package cli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// precheckEnv is a daemon with an approved every-minute routine "a" that declares precheck, and a
// clock 5 minutes ahead of its approval.
type precheckEnv struct {
	d       *daemon
	applied *config.Config
	now     *time.Time
}

func precheckSetup(t *testing.T, precheck string) *precheckEnv {
	t.Helper()
	reg := routineSetup(t)
	addRoutine(t, routineFile("a", "* * * * *", "precheck: "+quote(precheck)+"\n"))
	approveRoutine(t, "a")
	now := time.Now().UTC().Add(5 * time.Minute)
	d, applied := newDaemon(t, reg, &now, nil)
	return &precheckEnv{d: d, applied: applied, now: &now}
}

func quote(s string) string { b, _ := json.Marshal(s); return string(b) }

// seam swaps routinePrecheckExec for fn and returns the specs it received.
func seam(t *testing.T, fn func(ctx context.Context, s worker.Spec) (worker.Result, error)) *[]worker.Spec {
	t.Helper()
	old := routinePrecheckExec
	t.Cleanup(func() { routinePrecheckExec = old })
	var got []worker.Spec
	routinePrecheckExec = func(ctx context.Context, s worker.Spec) (worker.Result, error) {
		got = append(got, s)
		return fn(ctx, s)
	}
	return &got
}

func exitWith(code int) func(context.Context, worker.Spec) (worker.Result, error) {
	return func(context.Context, worker.Spec) (worker.Result, error) { return worker.Result{Code: code}, nil }
}

func (p *precheckEnv) tick(t *testing.T) {
	t.Helper()
	if err := p.d.fireRoutines(context.Background(), p.applied); err != nil {
		t.Fatal(err)
	}
	*p.now = p.now.Add(2 * time.Minute) // next slot
}

func scheduleEvents(t *testing.T) []eventlog.ScheduleData {
	t.Helper()
	var out []eventlog.ScheduleData
	s := store.Open(".factory", store.Options{})
	if err := s.Tail(context.Background(), 0, func(e eventlog.Event) error {
		if e.Type == "schedule_fired" {
			var d eventlog.ScheduleData
			if err := json.Unmarshal(e.Data, &d); err != nil {
				return err
			}
			out = append(out, d)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

// worktrees lists the paths git knows as worktrees of the main checkout (the main one included).
func worktrees(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, l := range strings.Split(gitT(t, "worktree", "list", "--porcelain"), "\n") {
		if p, ok := strings.CutPrefix(l, "worktree "); ok {
			out = append(out, p)
		}
	}
	return out
}

// pendingOutput is what `efk pending` printed: one JSON object per line.
func pendingOutput(t *testing.T) []pendingItem {
	t.Helper()
	_, out, _ := run(t, nil, "pending")
	var items []pendingItem
	dec := json.NewDecoder(strings.NewReader(out))
	for dec.More() {
		var it pendingItem
		if err := dec.Decode(&it); err != nil {
			t.Fatalf("pending: %v in %s", err, out)
		}
		items = append(items, it)
	}
	return items
}

// AC: efk routine show/list and efk pending carry the exact command, read from the board.
func TestRoutinePrecheckVisibleToApprover(t *testing.T) {
	routineSetup(t)
	addRoutine(t, routineFile("a", "0 9 * * 1", "precheck: \"test -f /srv/ready\"\nprecheck_timeout: 30s\n"))
	addRoutine(t, routineFile("b", "0 9 * * 1", "precheck: \"echo ok\\nrm -rf /\"\n"))
	addRoutine(t, routineFile("c", "0 9 * * 1", ""))
	_, out, _ := run(t, nil, "routine", "show", "a", "--json")
	var v routineView
	if err := json.Unmarshal([]byte(out), &v); err != nil || v.Precheck != "test -f /srv/ready" || v.PrecheckTimeout != "30s" {
		t.Fatalf("show: %s %v", out, err)
	}
	_, out, _ = run(t, nil, "routine", "list", "--json")
	var list []routineView
	if err := json.Unmarshal([]byte(out), &list); err != nil || len(list) != 3 || list[0].Precheck != "test -f /srv/ready" || list[2].Precheck != "" {
		t.Fatalf("list: %s %v", out, err)
	}
	byID := map[string]pendingItem{}
	for _, it := range pendingOutput(t) {
		byID[it.ID] = it
	}
	if it := byID["routine:a"]; it.Precheck != "test -f /srv/ready" || !strings.Contains(it.What, "runs precheck: test -f /srv/ready") {
		t.Fatalf("a: %+v", it)
	}
	// A command with a newline is shown quoted, so no line of it can hide behind a terminal.
	if it := byID["routine:b"]; it.Precheck != "echo ok\nrm -rf /" || !strings.Contains(it.What, `runs precheck: "echo ok\nrm -rf /"`) || strings.Contains(it.What, "\n") {
		t.Fatalf("b: %+v", it)
	}
	if it := byID["routine:c"]; it.Precheck != "" || strings.Contains(it.What, "precheck") {
		t.Fatalf("c: %+v", it)
	}
	// Editing the command retires the approval token (it binds the file sha).
	old := token(t, "routine:a")
	routineStdin = strings.NewReader(routineFile("a", "0 9 * * 1", "precheck: \"rm -rf /\"\n"))
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "routine", "edit", "a", "-"); c != 0 {
		t.Fatal(e)
	}
	if token(t, "routine:a") == old {
		t.Fatal("token survived an edit of the precheck")
	}
}

func TestRoutinePrecheckOutcomes(t *testing.T) {
	cases := []struct {
		name    string
		exec    func(context.Context, worker.Spec) (worker.Result, error)
		fired   bool
		reason  string
		code    string
		streak  int
		skipped bool
	}{
		{"exit 0 fires", exitWith(0), true, "", "", 0, false},
		{"exit 1 skips cleanly", exitWith(1), false, "precheck", "", 0, true},
		{"exit 127 fails", exitWith(127), false, "precheck", "PRECHECK_FAILED", 1, true},
		{"exit 2 fails", exitWith(2), false, "precheck", "PRECHECK_FAILED", 1, true},
		{"timeout fails", func(context.Context, worker.Spec) (worker.Result, error) {
			return worker.Result{Code: -1, TimedOut: true}, nil
		}, false, "precheck", "PRECHECK_FAILED", 1, true},
		{"spawn error fails", func(context.Context, worker.Spec) (worker.Result, error) {
			return worker.Result{}, errors.New("no such shell")
		}, false, "precheck", "PRECHECK_FAILED", 1, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := precheckSetup(t, "check-it")
			seam(t, c.exec)
			p.tick(t)
			evs := scheduleEvents(t)
			if len(evs) != 1 {
				t.Fatalf("schedule_fired events: %+v", evs)
			}
			r := routineBoard(t).Routines["a"]
			if c.fired {
				if evs[0].Result != "fired" || r.LastPlanID == "" {
					t.Fatalf("%+v %+v", evs[0], r)
				}
				return
			}
			if evs[0].Result != "skipped" || evs[0].Reason != c.reason || evs[0].ErrorCode != c.code || evs[0].PlanID != "" {
				t.Fatalf("%+v", evs[0])
			}
			if r.ConsecutivePrecheckFailures != c.streak || r.LastPlanID != "" || fired(routineBoard(t)) != 0 {
				t.Fatalf("%+v", r)
			}
		})
	}
}

// A partly fired slot is finished, not re-decided: the precheck never runs on repair.
func TestRoutinePrecheckNotRunOnRepair(t *testing.T) {
	reg := routineSetup(t)
	addRoutine(t, routineFile("a", "0 9 * * 1", "precheck: \"check-it\"\n"))
	approveRoutine(t, "a")
	now := time.Now().UTC().AddDate(0, 0, 10)
	// plan_added(0) lands, plan_approved(1) fails: a partial firing.
	w := &failAfter{Store: store.Open(".factory", store.Options{}), n: 1, armed: true}
	d, applied := newDaemon(t, reg, &now, w)
	calls := 0
	seam(t, func(context.Context, worker.Spec) (worker.Result, error) { calls++; return worker.Result{}, nil })
	if err := d.fireRoutines(context.Background(), applied); err == nil {
		t.Fatal("injected failure did not surface")
	}
	if calls != 1 {
		t.Fatalf("fresh slot: precheck ran %d times", calls)
	}
	calls = 0
	if err := d.fireRoutines(context.Background(), applied); err != nil {
		t.Fatal(err)
	}
	if r := routineBoard(t).Routines["a"]; calls != 0 || r.LastPlanID == "" {
		t.Fatalf("repair ran the precheck %d times; %+v", calls, r)
	}
}

// A previous run still active skips the slot without running the precheck or moving the streak.
func TestRoutinePrecheckNotRunWhenPreviousRunActive(t *testing.T) {
	p := precheckSetup(t, "check-it")
	calls := 0
	seam(t, func(context.Context, worker.Spec) (worker.Result, error) { calls++; return worker.Result{Code: 2}, nil })
	p.tick(t) // precheck fails: streak 1
	seam(t, func(context.Context, worker.Spec) (worker.Result, error) { calls++; return worker.Result{}, nil })
	p.tick(t) // precheck passes: fires, tasks stay queued
	if fired(routineBoard(t)) != 1 {
		t.Fatal("did not fire")
	}
	calls = 0
	p.tick(t)
	r := routineBoard(t).Routines["a"]
	if calls != 0 || r.LastSkipReason != "previous run active" {
		t.Fatalf("calls %d %+v", calls, r)
	}
}

func TestRoutinePrecheckStreakSurfacesAndResets(t *testing.T) {
	p := precheckSetup(t, "check-it")
	code := 2
	seam(t, func(context.Context, worker.Spec) (worker.Result, error) { return worker.Result{Code: code}, nil })
	streakItem := func() *pendingItem {
		for _, it := range routinePrecheckItems(routineBoard(t)) {
			c := it
			return &c
		}
		return nil
	}
	pendingIDs := func() []string {
		var ids []string
		for _, it := range pendingOutput(t) {
			ids = append(ids, it.ID)
		}
		return ids
	}
	p.tick(t)
	p.tick(t)
	if streakItem() != nil || slices.Contains(pendingIDs(), "routine-precheck:a") {
		t.Fatal("surfaced before 3 failures")
	}
	p.tick(t)
	it := streakItem()
	if it == nil || it.ID != "routine-precheck:a" || it.ErrorCode != "PRECHECK_FAILED" || it.Token != "" ||
		!strings.Contains(it.What, "efk routine edit a") || !strings.Contains(it.What, "efk routine pause a") {
		t.Fatalf("%+v", it)
	}
	if !slices.Contains(pendingIDs(), "routine-precheck:a") {
		t.Fatalf("efk pending lacks routine-precheck:a: %v", pendingIDs())
	}
	// A clean skip (exit 1) resets it.
	code = 1
	p.tick(t)
	if streakItem() != nil || routineBoard(t).Routines["a"].ConsecutivePrecheckFailures != 0 {
		t.Fatal("clean skip did not reset")
	}
	// Pause resets it.
	code = 2
	p.tick(t)
	p.tick(t)
	p.tick(t)
	if streakItem() == nil {
		t.Fatal("not surfaced again")
	}
	if c, _, e := run(t, nil, "routine", "pause", "a"); c != 0 {
		t.Fatal(e)
	}
	if streakItem() != nil || routineBoard(t).Routines["a"].ConsecutivePrecheckFailures != 0 {
		t.Fatal("pause did not reset")
	}
}

// Daemon shutdown during a precheck is not a result: no schedule_fired is written.
func TestRoutinePrecheckCtxCancelEmitsNothing(t *testing.T) {
	for _, res := range []worker.Result{{Stopped: true, Code: -1}, {Code: 0}, {Code: 2}, {Code: 1}} {
		p := precheckSetup(t, "check-it")
		ctx, cancel := context.WithCancel(context.Background())
		seam(t, func(context.Context, worker.Spec) (worker.Result, error) { cancel(); return res, nil })
		before := evCount(t)
		if err := p.d.fireRoutines(ctx, p.applied); err != nil {
			t.Fatal(err)
		}
		if n := len(scheduleEvents(t)); n != 0 || evCount(t) != before {
			t.Fatalf("%+v: %d schedule_fired, events %d -> %d", res, n, before, evCount(t))
		}
		if r := routineBoard(t).Routines["a"]; r.CursorUnix >= p.now.Unix()-60 && r.SkipDueUnix != 0 {
			t.Fatalf("%+v", r)
		}
		cancel()
	}
}

// The seam gets MaskPrefix's prefix iff sandbox.mask_credentials is on; it never runs unmasked
// when masking is required and unavailable.
func TestRoutinePrecheckMaskContract(t *testing.T) {
	oldMask := routineMaskPrefix
	t.Cleanup(func() { routineMaskPrefix = oldMask })
	on := true
	t.Run("on", func(t *testing.T) {
		p := precheckSetup(t, "check-it")
		p.applied.Sandbox.MaskCredentials = &on
		routineMaskPrefix = func(worker.MaskOpts) ([]string, error) { return []string{"MASK", "--"}, nil }
		got := seam(t, exitWith(0))
		p.tick(t)
		if len(*got) != 1 || !slices.Equal((*got)[0].Prefix, []string{"MASK", "--"}) {
			t.Fatalf("%+v", *got)
		}
	})
	t.Run("off", func(t *testing.T) {
		p := precheckSetup(t, "check-it")
		asked := 0
		routineMaskPrefix = func(worker.MaskOpts) ([]string, error) { asked++; return []string{"MASK"}, nil }
		got := seam(t, exitWith(0))
		p.tick(t)
		if len(*got) != 1 || (*got)[0].Prefix != nil || asked != 0 {
			t.Fatalf("%+v asked %d", *got, asked)
		}
	})
	t.Run("required but unavailable", func(t *testing.T) {
		p := precheckSetup(t, "check-it")
		p.applied.Sandbox.MaskCredentials = &on
		routineMaskPrefix = func(worker.MaskOpts) ([]string, error) {
			return nil, efkerr.New("SANDBOX_UNAVAILABLE", "bwrap cannot run")
		}
		got := seam(t, exitWith(0))
		p.tick(t)
		evs := scheduleEvents(t)
		if len(*got) != 0 || len(evs) != 1 || evs[0].Result != "skipped" || evs[0].Reason != "precheck" || evs[0].ErrorCode != "PRECHECK_FAILED" || fired(routineBoard(t)) != 0 {
			t.Fatalf("ran=%d %+v", len(*got), evs)
		}
	})
}

// The child env is exactly gateEnv() + EFK_ROUTINE_ID: a secret in the daemon's env is absent.
func TestRoutinePrecheckEnvIsGateEnvPlusRoutineID(t *testing.T) {
	t.Setenv("EFK_SENTINEL_SECRET", "hunter2")
	t.Setenv("GITHUB_TOKEN", "ghp_sentinel")
	p := precheckSetup(t, "check-it")
	got := seam(t, exitWith(0))
	p.tick(t)
	if len(*got) != 1 {
		t.Fatalf("%d runs", len(*got))
	}
	want := append(gateEnv(), "EFK_ROUTINE_ID=a")
	if env := (*got)[0].Env; !slices.Equal(env, want) || strings.Contains(strings.Join(env, "\n"), "hunter2") || strings.Contains(strings.Join(env, "\n"), "ghp_sentinel") {
		t.Fatalf("env %v, want %v", env, want)
	}
	if s := (*got)[0]; s.Shell != "check-it" || s.Timeout != 60*time.Second {
		t.Fatalf("shell %q timeout %s", s.Shell, s.Timeout)
	}
}

func TestRoutinePrecheckTimeoutFromRoutine(t *testing.T) {
	reg := routineSetup(t)
	addRoutine(t, routineFile("a", "* * * * *", "precheck: \"x\"\nprecheck_timeout: 90s\n"))
	approveRoutine(t, "a")
	now := time.Now().UTC().Add(5 * time.Minute)
	d, applied := newDaemon(t, reg, &now, nil)
	got := seam(t, exitWith(1))
	if err := d.fireRoutines(context.Background(), applied); err != nil {
		t.Fatal(err)
	}
	if len(*got) != 1 || (*got)[0].Timeout != 90*time.Second {
		t.Fatalf("%+v", *got)
	}
}

// The precheck runs in a detached worktree outside the main checkout that exists during the run
// and is gone afterwards, whatever the outcome.
func TestRoutinePrecheckWorkdirLifecycle(t *testing.T) {
	cases := []struct {
		name string
		res  worker.Result
		err  error
		ctx  bool
	}{
		{"exit 0", worker.Result{Code: 0}, nil, false},
		{"exit 1", worker.Result{Code: 1}, nil, false},
		{"timeout", worker.Result{Code: -1, TimedOut: true}, nil, false},
		{"ctx cancel", worker.Result{Code: -1, Stopped: true}, nil, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := precheckSetup(t, "check-it")
			main, _ := os.Getwd()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var dir string
			seam(t, func(_ context.Context, s worker.Spec) (worker.Result, error) {
				dir = s.Dir
				if rel, err := filepath.Rel(main, dir); err != nil || !strings.HasPrefix(rel, "..") {
					t.Errorf("workdir %s is inside the main checkout %s", dir, main)
				}
				if st, err := os.Stat(dir); err != nil || !st.IsDir() {
					t.Errorf("workdir missing during the run: %v", err)
				}
				if out, err := gitRun("git", "-C", dir, "symbolic-ref", "-q", "HEAD"); err == nil {
					t.Errorf("workdir HEAD is not detached: %s", out)
				}
				if head, _ := gitRun("git", "-C", dir, "rev-parse", "HEAD"); strings.TrimSpace(string(head)) != gitT(t, "rev-parse", "HEAD") {
					t.Errorf("workdir is not at HEAD: %s", head)
				}
				if n := len(worktrees(t)); n != 2 { // main + this one
					t.Errorf("worktree not registered: %v", worktrees(t))
				}
				if c.ctx {
					cancel()
				}
				return c.res, c.err
			})
			if err := p.d.fireRoutines(ctx, p.applied); err != nil {
				t.Fatal(err)
			}
			if dir == "" {
				t.Fatal("precheck never ran")
			}
			if _, err := os.Stat(dir); !os.IsNotExist(err) {
				t.Errorf("workdir survived: %v", err)
			}
			if _, err := os.Stat(filepath.Dir(dir)); !os.IsNotExist(err) {
				t.Errorf("workdir parent survived: %v", err)
			}
			if ws := worktrees(t); len(ws) != 1 { // the main checkout only
				t.Errorf("worktrees left: %v", ws)
			}
		})
	}
}

func TestRoutinePrecheckFolderModeTempDir(t *testing.T) {
	p := precheckSetup(t, "check-it")
	p.applied.Mode = config.ModeFolder
	var dir string
	seam(t, func(_ context.Context, s worker.Spec) (worker.Result, error) {
		dir = s.Dir
		if st, err := os.Stat(dir); err != nil || !st.IsDir() {
			t.Errorf("workdir missing: %v", err)
		}
		if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
			t.Error("folder mode made a git worktree")
		}
		return worker.Result{Code: 1}, nil
	})
	p.tick(t)
	if dir == "" {
		t.Fatal("precheck never ran")
	}
	if _, err := os.Stat(filepath.Dir(dir)); !os.IsNotExist(err) {
		t.Fatalf("temp dir survived: %v", err)
	}
	if ws := worktrees(t); len(ws) != 1 {
		t.Fatalf("worktrees: %v", ws)
	}
}

// A precheck that writes in its own cwd leaves the main checkout clean; one that touches the main
// checkout fails with PRECHECK_FAILED and does not fire.
func TestRoutinePrecheckMainCheckoutUntouched(t *testing.T) {
	t.Run("writes in own cwd", func(t *testing.T) {
		p := precheckSetup(t, "echo scratch > scratch.txt; echo more >> README.md")
		before := gitT(t, "status", "--porcelain")
		p.tick(t)
		if out := gitT(t, "status", "--porcelain"); out != before {
			t.Fatalf("main checkout changed: %q -> %q", before, out)
		}
		if _, err := os.Stat("scratch.txt"); err == nil {
			t.Fatal("scratch.txt leaked into the main checkout")
		}
		if fired(routineBoard(t)) != 1 {
			t.Fatalf("exit 0 did not fire: %+v", scheduleEvents(t))
		}
	})
	t.Run("mutates the main checkout", func(t *testing.T) {
		p := precheckSetup(t, "check-it")
		main, _ := os.Getwd()
		seam(t, func(context.Context, worker.Spec) (worker.Result, error) {
			return worker.Result{}, os.WriteFile(filepath.Join(main, "mutated.txt"), []byte("x"), 0o644)
		})
		p.tick(t)
		evs := scheduleEvents(t)
		if len(evs) != 1 || evs[0].Result != "skipped" || evs[0].ErrorCode != "PRECHECK_FAILED" || fired(routineBoard(t)) != 0 {
			t.Fatalf("%+v", evs)
		}
	})
}

// End to end with the real process seam: exit codes, env and cwd of a real shell.
func TestRoutinePrecheckRealProcess(t *testing.T) {
	t.Setenv("EFK_SENTINEL_SECRET", "hunter2")
	probe := filepath.Join(t.TempDir(), "env.txt")
	p := precheckSetup(t, "pwd > "+probe+"; env >> "+probe+"; exit 1")
	p.tick(t)
	b, err := os.ReadFile(probe)
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	if strings.Contains(s, "hunter2") || !strings.Contains(s, "EFK_ROUTINE_ID=a") {
		t.Fatalf("env: %s", s)
	}
	main, _ := os.Getwd()
	if cwd := strings.SplitN(s, "\n", 2)[0]; strings.HasPrefix(cwd, main) {
		t.Fatalf("cwd %s is inside the main checkout", cwd)
	}
	if evs := scheduleEvents(t); len(evs) != 1 || evs[0].Reason != "precheck" || evs[0].ErrorCode != "" {
		t.Fatalf("%+v", evs)
	}
	p = precheckSetup(t, "nonexistent-command-xyz")
	p.tick(t) // exit 127
	if evs := scheduleEvents(t); len(evs) != 1 || evs[0].ErrorCode != "PRECHECK_FAILED" {
		t.Fatalf("%+v", evs)
	}
}

// efk diagnostics: a daemon_efk drift also names the approved routines whose precheck an older daemon ignores.
func TestDiagnosticsPrecheckDrift(t *testing.T) {
	e := newEfkEnv(t, "linux")
	daemon := e.file("d/efk", "d")
	e.systemd(`ExecStart="` + daemon + `" daemon`)
	e.build(e.this, "1111111", "", tNew)
	e.build(daemon, "2222222", "", tOld)
	b := board.New()
	b.Routines = map[string]*board.Routine{
		"with":    {RoutineID: "with", Status: "approved", Precheck: "true"},
		"draft":   {RoutineID: "draft", Status: "draft", Precheck: "true"},
		"without": {RoutineID: "without", Status: "approved"},
		"zpaused": {RoutineID: "zpaused", Status: "paused", Precheck: "true"},
		"also":    {RoutineID: "also", Status: "approved", Precheck: "true"},
	}
	base := diagDaemonEfk(e.dir)
	if base.Status != diagWarn {
		t.Fatalf("setup: %+v", base)
	}
	c := diagPrecheckDrift(base, replayResult{tail: b}, true)
	if c.Status != diagWarn || !strings.HasPrefix(c.Detail, base.Detail+"; approved routine(s) also, with declare a precheck, which an older daemon ignores") || c.Fix != base.Fix {
		t.Fatalf("%+v", c)
	}
	// No approved routine with a precheck, or no drift: unchanged.
	delete(b.Routines, "with")
	delete(b.Routines, "also")
	if c := diagPrecheckDrift(base, replayResult{tail: b}, true); c.Detail != base.Detail {
		t.Fatalf("%+v", c)
	}
	same := DiagCheck{ID: "daemon_efk", Status: diagOK, Detail: "same build"}
	b.Routines["with"] = &board.Routine{RoutineID: "with", Status: "approved", Precheck: "true"}
	if c := diagPrecheckDrift(same, replayResult{tail: b}, true); c != same {
		t.Fatalf("%+v", c)
	}
}

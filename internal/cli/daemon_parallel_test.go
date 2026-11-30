package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// parallelSetup builds a factory with n queued PRODUCE tasks (plan "q", tasks t01..tnn) whose
// worker logs "S <task>" / "E <task>" lines to runs.log around a sleep. limits.max_workers is set
// in the file only (operational: no apply needed).
func parallelSetup(t *testing.T, n, workers int, sleep string) string {
	t.Helper()
	daemonSetup(t, "HUMAN")
	runlog := filepath.Join(t.TempDir(), "runs.log") // outside the checkout: plan runs check git status
	ws, _ := filepath.Abs("worker.sh")
	script := "#!/bin/sh\nb=$(basename \"$PWD\")\necho S $b >> " + runlog + "\ncase $b in *slow*) sleep 3;; *) sleep " + sleep + ";; esac\n" +
		"echo done > out.txt && git add out.txt && git -c user.name=w -c user.email=w@w -c commit.gpgsign=false commit -qm work\n" +
		"echo E $b >> " + runlog + "\necho '{\"summary\":\"did it\"}' > \"$1/result.json\"\n"
	_ = os.WriteFile(ws, []byte(script), 0o755)
	cfg := "roles:\n  engineer: {stage: PRODUCE, command: \"" + ws + " {run_dir}\", env_allow: [PATH, HOME]}\n" +
		"effects:\n  gh.pr_create: {enabled: true}\n  git.merge_pr: {enabled: true}\n" +
		"gates:\n  commands:\n    test: \"test -f out.txt\"\nsdlc:\n  repos: [o/r]\n  base_branches: [main]\n"
	if err := os.WriteFile(".factory/efk.yaml", []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	setWorkers(t, workers)
	// drop the setup's own task so only q.* counts
	cancelViaDaemonless(t)
	if n > 0 {
		addTasks(t, "q", n)
	}
	return runlog
}

func cancelViaDaemonless(t *testing.T) {
	t.Helper()
	b := boardOf(t)
	if tk := b.Tasks["p.a"]; tk != nil {
		if err := cancelTask(&cfgEnv{dir: ".factory"}, tk, "TEST"); err != nil {
			t.Fatal(err)
		}
	}
}

func setWorkers(t *testing.T, n int) {
	t.Helper()
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	s := string(cfg)
	if i := strings.Index(s, "limits:"); i >= 0 {
		s = s[:i]
	}
	if err := os.WriteFile(".factory/efk.yaml", []byte(s+fmt.Sprintf("limits:\n  max_workers: %d\n", n)), 0o644); err != nil {
		t.Fatal(err)
	}
}

func addTasks(t *testing.T, plan string, n int, names ...string) {
	t.Helper()
	var b strings.Builder
	b.WriteString("id: " + plan + "\ntier: HUMAN\n")
	if len(names) == 0 {
		for i := 1; i <= n; i++ {
			names = append(names, fmt.Sprintf("t%02d", i))
		}
	}
	for _, nm := range names {
		b.WriteString("## " + nm + ": Write out.txt\n")
	}
	_ = os.WriteFile(plan+".md", []byte(b.String()), 0o644)
	if c, _, e := run(t, nil, "plan", "add", plan+".md"); c != 0 {
		t.Fatal(e)
	}
}

// maxOverlap reads runs.log and returns the peak number of S-without-E at once.
func maxOverlap(t *testing.T, path string) (peak, starts int) {
	t.Helper()
	b, _ := os.ReadFile(path)
	cur := 0
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		switch {
		case strings.HasPrefix(l, "S "):
			cur++
			starts++
		case strings.HasPrefix(l, "E "):
			cur--
		}
		if cur > peak {
			peak = cur
		}
	}
	return peak, starts
}

func events(t *testing.T) []eventlog.Event {
	t.Helper()
	var evs []eventlog.Event
	_ = eventlog.ReadFrom(context.Background(), ".factory/events.jsonl", 0, "", 0, func(ev eventlog.Event, _ int64) error {
		evs = append(evs, ev)
		return nil
	})
	return evs
}

func evTask(ev eventlog.Event) string {
	var d struct {
		TaskID string `json:"task_id"`
	}
	_ = json.Unmarshal(ev.Data, &d)
	return d.TaskID
}

func logLines(t *testing.T, out string) []map[string]any {
	t.Helper()
	var ms []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(out), "\n") {
		if l == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("invalid JSON log line %q: %v", l, err)
		}
		ms = append(ms, m)
	}
	return ms
}

// AC-2
func TestDaemonParallelRuns(t *testing.T) {
	runlog := parallelSetup(t, 3, 3, "2")
	t0 := time.Now()
	c, out, e := run(t, nil, "daemon", "--once")
	if c != 0 {
		t.Fatal(out, e)
	}
	// below the sequential floor (3 x 2s); overlap == 3 below is the strict proof
	if d := time.Since(t0); d >= 6*time.Second {
		t.Fatalf("3 x 2s runs with max_workers 3 took %s", d)
	}
	var lastClaim, firstSubmit uint64
	for _, ev := range events(t) {
		if ev.Type == "claimed" && strings.HasPrefix(evTask(ev), "q.") {
			lastClaim = ev.Seq
		}
		if ev.Type == "submitted" && firstSubmit == 0 {
			firstSubmit = ev.Seq
		}
	}
	if lastClaim == 0 || firstSubmit == 0 || lastClaim > firstSubmit {
		t.Fatalf("claims not all before first submit: last claim %d first submit %d", lastClaim, firstSubmit)
	}
	if p, s := maxOverlap(t, runlog); p != 3 || s != 3 {
		t.Fatalf("overlap %d starts %d", p, s)
	}
	for _, id := range []string{"q.t01", "q.t02", "q.t03"} {
		if tk := task(t, id); tk.Status != board.StatusSubmitted {
			t.Fatalf("%s %+v", id, tk)
		}
	}
}

// AC-3, AC-7
func TestDaemonParallelCap(t *testing.T) {
	runlog := parallelSetup(t, 5, 2, "1")
	var out string
	for i := 0; i < 4; i++ {
		c, o, e := run(t, nil, "daemon", "--once")
		if c != 0 {
			t.Fatal(o, e)
		}
		out += o
	}
	if p, s := maxOverlap(t, runlog); p != 2 || s != 5 {
		t.Fatalf("overlap %d starts %d", p, s)
	}
	for _, m := range logLines(t, out) {
		if m["step"] == "produce" {
			w, ok := m["worker"].(float64)
			if !ok || w < 1 || w > 2 {
				t.Fatalf("worker slot %v", m)
			}
		}
	}
}

// AC-4: default 1 → steps run inline, one at a time, no worker field.
func TestDaemonDefaultSequential(t *testing.T) {
	runlog := parallelSetup(t, 3, 1, "0")
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Split(string(cfg), "limits:")[0]), 0o644) // unset → default
	c, out, e := run(t, nil, "daemon", "--once")
	if c != 0 {
		t.Fatal(out, e)
	}
	if p, s := maxOverlap(t, runlog); p != 1 || s != 3 {
		t.Fatalf("overlap %d starts %d", p, s)
	}
	if strings.Contains(out, `"worker"`) {
		t.Fatal("worker field at max_workers 1:", out)
	}
}

// AC-5, AC-7, AC-8
func TestDaemonParallelNoDoubleClaim(t *testing.T) {
	runlog := parallelSetup(t, 8, 4, "1")
	var out string
	for i := 0; i < 3; i++ {
		c, o, e := run(t, nil, "daemon", "--once")
		if c != 0 {
			t.Fatal(o, e)
		}
		out += o
	}
	claims := map[string]int{}
	for _, ev := range events(t) {
		if ev.Type == "claimed" {
			claims[evTask(ev)]++
		}
	}
	for i := 1; i <= 8; i++ {
		id := fmt.Sprintf("q.t%02d", i)
		if claims[id] != 1 {
			t.Fatalf("%s claimed %d times: %v", id, claims[id], claims)
		}
		ws := filepath.Join(".worktrees", id)
		if br := strings.TrimSpace(gitT(t, "-C", ws, "rev-parse", "--abbrev-ref", "HEAD")); br != "efk/"+id {
			t.Fatalf("%s on %q", ws, br)
		}
	}
	if p, _ := maxOverlap(t, runlog); p > 4 || p < 2 {
		t.Fatalf("overlap %d", p)
	}
	for _, m := range logLines(t, out) {
		if m["step"] == "produce" {
			if w, ok := m["worker"].(float64); !ok || w < 1 || w > 4 {
				t.Fatalf("worker slot %v", m)
			}
		}
	}
	for _, bad := range []string{"WORKSPACE_FAILED", "index.lock", "cannot lock ref"} {
		if strings.Contains(out, bad) {
			t.Fatal(bad, out)
		}
	}
}

// AC-6: bookkeeping runs on the tick while a long run is in flight.
func TestDaemonParallelVerifyWhileInFlight(t *testing.T) {
	parallelSetup(t, 0, 2, "0")
	addTasks(t, "f", 0, "fast")
	if c, o, e := run(t, nil, "daemon", "--once"); c != 0 || task(t, "f.fast").Status != board.StatusSubmitted {
		t.Fatal(o, e)
	}
	addTasks(t, "s", 0, "slow")
	c, out, e := run(t, nil, "daemon", "--once")
	if c != 0 {
		t.Fatal(out, e)
	}
	verifyAt, slowAt := -1, -1
	for i, m := range logLines(t, out) {
		if m["step"] == "verify" && m["task_id"] == "f.fast" {
			verifyAt = i
		}
		if m["step"] == "produce" && m["task_id"] == "s.slow" {
			slowAt = i
		}
	}
	if verifyAt < 0 || slowAt < 0 || verifyAt > slowAt {
		t.Fatalf("verify %d slow %d\n%s", verifyAt, slowAt, out)
	}
	var verified, slowSub uint64
	for _, ev := range events(t) {
		if (ev.Type == "verified_pass" || ev.Type == "verified_fail") && evTask(ev) == "f.fast" {
			verified = ev.Seq
		}
		if ev.Type == "submitted" && evTask(ev) == "s.slow" {
			slowSub = ev.Seq
		}
	}
	if verified == 0 || slowSub == 0 || verified > slowSub {
		t.Fatalf("verified seq %d, slow submitted seq %d", verified, slowSub)
	}
}

// AC-9: a signal stops dispatch; in-flight runs settle; exit 0.
func TestDaemonParallelShutdown(t *testing.T) {
	runlog := parallelSetup(t, 3, 2, "20")
	var (
		c       int
		out, e  string
		wg      sync.WaitGroup
		started = time.Now()
	)
	wg.Add(1)
	go func() { defer wg.Done(); c, out, e = run(t, nil, "daemon", "--interval", "100ms") }()
	for {
		if _, s := maxOverlap(t, runlog); s >= 2 {
			break
		}
		if time.Since(started) > 15*time.Second {
			t.Fatal("runs never started")
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = syscall.Kill(os.Getpid(), syscall.SIGTERM)
	wg.Wait()
	if c != 0 {
		t.Fatal(c, out, e)
	}
	if time.Since(started) > 15*time.Second {
		t.Fatal("daemon waited for the full sleep instead of cancelling")
	}
	claims := 0
	for _, ev := range events(t) {
		if ev.Type == "claimed" {
			claims++
		}
	}
	if claims != 2 {
		t.Fatalf("claims after signal: %d", claims)
	}
	if tk := task(t, "q.t03"); tk.Status != board.StatusQueued {
		t.Fatalf("%+v", tk)
	}
	for _, id := range []string{"q.t01", "q.t02"} {
		if tk := task(t, id); tk.Status == board.StatusClaimed {
			t.Fatalf("%s left claimed: %+v", id, tk)
		}
	}
}

// AC-12: plan runs mixed with produce runs leave no temp worktrees and no git lock errors.
func TestDaemonParallelMixedPlan(t *testing.T) {
	parallelSetup(t, 3, 3, "1")
	sp, _ := filepath.Abs("planner.sh")
	// like plannerScript, but a unique plan id per run so two drafts do not collide
	_ = os.WriteFile(sp, []byte("#!/bin/sh\nprintf 'id: p%s\\n## a: Write out.txt\\nCreate out.txt.\\n' $$ > \"$1/plan.md\"\n"+
		"echo '{\"summary\":\"planned\",\"artifacts\":[\"plan.md\"]}' > \"$2/result.json\"\n"), 0o755)
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	pl := "  planner: {stage: PLAN, command: \"" + sp + " {artifacts_dir} {run_dir}\", env_allow: [PATH, HOME]}\n"
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(cfg), "roles:\n", "roles:\n"+pl, 1)), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	setWorkers(t, 3)
	areg := effect.NewRegistry()
	_ = sdlc.Register(areg, nil)
	Register("ask", Ask(areg))
	for _, id := range []string{"one", "two"} {
		if c, o, e := run(t, nil, "ask", "add "+id, "--id", id); c != 0 {
			t.Fatal(o, e)
		}
	}
	var out string
	for i := 0; i < 3; i++ {
		c, o, e := run(t, nil, "daemon", "--once")
		if c != 0 {
			t.Fatal(o, e)
		}
		out += o
	}
	logLines(t, out)
	for _, bad := range []string{"WORKSPACE_FAILED", "index.lock", "cannot lock ref", "PLAN_TOUCHED_REPO"} {
		if strings.Contains(out, bad) {
			t.Fatal(bad, out)
		}
	}
	wl, _ := exec.Command("git", "worktree", "list").Output()
	if strings.Contains(string(wl), "efk-plan-") {
		t.Fatal(string(wl))
	}
	for _, id := range []string{"ask-one.plan", "ask-two.plan"} {
		if tk := task(t, id); tk.Status != board.StatusVerifiedPass {
			t.Fatalf("%s %+v", id, tk)
		}
	}
}

// AC-13: lowering the limit below the in-flight count dispatches nothing (inline runs included)
// until runs finish; nothing in flight is touched.
func TestDaemonLimitLoweredMidFlight(t *testing.T) {
	runlog := parallelSetup(t, 2, 1, "0")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	var logs bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &logs, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{"other": 1}}
	waitRuns(t, d)
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	d.wg.Wait()
	if _, s := maxOverlap(t, runlog); s != 0 {
		t.Fatalf("%d runs started past the cap", s)
	}
	d.busy = map[string]int{}
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if p, s := maxOverlap(t, runlog); s != 2 || p != 1 {
		t.Fatalf("after drain: starts %d overlap %d\n%s", s, p, logs.String())
	}
}

// A tick error that is not a signal-driven cancel (here: no efk.yaml) still fails the daemon, in
// --once and in the loop; it is not hidden as a clean shutdown.
func TestDaemonTickErrorNotHiddenAsShutdown(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("daemon", Daemon(effect.NewRegistry(), nil))
	_ = os.MkdirAll(".factory", 0o755)
	for _, args := range [][]string{{"daemon", "--once"}, {"daemon", "--interval", "10ms"}} {
		if c, _, e := run(t, nil, args...); c == 0 || !strings.Contains(e, "CONFIG_NOT_FOUND") {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
}

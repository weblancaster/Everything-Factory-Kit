package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// ckEnv is a syncSetup factory whose checkout sits on main, level with origin/main. The
// daemon stands for one process: start() makes a fresh one and records its baseline, as the
// Daemon verb does before its sweep.
type ckEnv struct {
	*syncEnv
	root    string
	adv     map[string]string // task id -> origin/main head its release seam pushed
	wsHeads map[string]string // task id -> HEAD of the worktree its worker got
}

func ckSetup(t *testing.T) *ckEnv {
	t.Helper()
	e := &ckEnv{syncEnv: syncSetup(t), adv: map[string]string{}, wsHeads: map[string]string{}}
	e.root, _ = filepath.Abs(".")
	e.d.e.dir = filepath.Join(e.root, ".factory") // absolute: the daemon runs with another working directory
	gitIn(t, ".", "add", "p.md")                  // the plan file daemonSetup leaves untracked: status starts empty
	gitIn(t, ".", "commit", "-qm", "plan")
	gitIn(t, ".", "push", "-q", "origin", "main")
	oldRun, oldM, oldH, oldT, oldB := gitRun, checkoutBeforeMerge, checkoutBeforeHook, checkoutHookTimeout, checkoutBoard
	t.Cleanup(func() {
		gitRun, checkoutBeforeMerge, checkoutBeforeHook, checkoutHookTimeout, checkoutBoard = oldRun, oldM, oldH, oldT, oldB
	})
	e.stubGit(t)
	e.start(t)
	return e
}

// start replaces the daemon with a fresh process: same log, seams carried over, baseline recorded.
func (e *ckEnv) start(t *testing.T) {
	t.Helper()
	old := e.d
	e.d = &daemon{e: old.e, reg: old.reg, out: e.logs, timeout: time.Minute, skip: map[string]string{}, busy: map[string]int{},
		waiting: map[string]bool{}, worker: old.worker, release: old.release}
	waitRuns(t, e.d)
	tk := task(t, "r.a") // the retry task of syncSetup is not part of these cases
	e.d.skip["r.a"] = skipKey(tk.Status, tk.Attempt)
	e.outside(t, func() {
		if err := e.d.recordBaseline(context.Background()); err != nil {
			t.Fatal(err)
		}
	})
}

// gitVerb is the git subcommand of args, after any leading `-C <dir>` and `-c <k=v>` pairs.
func gitVerb(args []string) string {
	for len(args) >= 2 && (args[0] == "-C" || args[0] == "-c") {
		args = args[2:]
	}
	if len(args) == 0 {
		return ""
	}
	return args[0]
}

// stubGit makes the daemon's git commands independent of the process's working directory in
// these tests: a checkout sync command must carry its own `-C <checkout>` (one that does not is
// a test failure, and fails like git outside a repository); the daemon's other commands
// (worktree add, fetch) run from the daemon's working directory in production and get the
// checkout here.
func (e *ckEnv) stubGit(t *testing.T) {
	t.Helper()
	real := gitRun
	gitRun = func(name string, args ...string) ([]byte, error) {
		if len(args) > 0 && args[0] == "-C" {
			return real(name, args...)
		}
		switch v := gitVerb(args); v {
		case "rev-parse", "remote", "symbolic-ref", "rev-list", "merge":
			t.Errorf("checkout sync ran git %v without -C", args)
			return []byte("fatal: not a git repository"), errors.New("exit status 128")
		case "status":
			if strings.Contains(strings.Join(args, " "), "--untracked-files=no") {
				t.Errorf("checkout sync ran git %v without -C", args)
				return []byte("fatal: not a git repository"), errors.New("exit status 128")
			}
		}
		return real(name, append([]string{"-C", e.root}, args...)...)
	}
}

// outside runs f, which drives the daemon, with the process's working directory outside the
// repo. The seams the daemon calls (release, worker, the checkout seams) run helpers that read
// the factory through relative paths, so they get the repo as working directory for their own
// duration only.
func (e *ckEnv) outside(t *testing.T, f func()) {
	t.Helper()
	other := t.TempDir()
	prev, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	inRoot := func(g func()) {
		if err := os.Chdir(prev); err != nil {
			t.Fatal(err)
		}
		defer func() {
			if err := os.Chdir(other); err != nil {
				t.Fatal(err)
			}
		}()
		g()
	}
	rel, wk, bm, bh, bd := e.d.release, e.d.worker, checkoutBeforeMerge, checkoutBeforeHook, checkoutBoard
	if rel != nil {
		e.d.release = func(args []string, o, er io.Writer) (err error) {
			inRoot(func() { err = rel(args, o, er) })
			return err
		}
	}
	if wk != nil {
		e.d.worker = func(tk *board.Task, ws string) (m map[string]any, err error) {
			inRoot(func() { m, err = wk(tk, ws) })
			return m, err
		}
	}
	if bm != nil {
		checkoutBeforeMerge = func() { inRoot(bm) }
	}
	if bh != nil {
		checkoutBeforeHook = func() { inRoot(bh) }
	}
	checkoutBoard = func(ctx context.Context, d *daemon) (b board.Board, err error) {
		inRoot(func() { b, err = bd(ctx, d) })
		return b, err
	}
	if err := os.Chdir(other); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := os.Chdir(prev); err != nil {
			t.Fatal(err)
		}
		e.d.release, e.d.worker, checkoutBeforeMerge, checkoutBeforeHook, checkoutBoard = rel, wk, bm, bh, bd
	}()
	f()
}

func (e *ckEnv) tick(t *testing.T) {
	t.Helper()
	if err := e.tryTick(t, context.Background()); err != nil {
		t.Fatal(err)
	}
}

func (e *ckEnv) tryTick(t *testing.T, ctx context.Context) (err error) {
	t.Helper()
	e.outside(t, func() { err = e.d.tick(ctx) })
	return err
}

func (e *ckEnv) co(t *testing.T) string { return gitIn(t, ".", "rev-parse", "HEAD") }

func (e *ckEnv) origin(t *testing.T) string { return gitIn(t, ".", "rev-parse", "origin/main") }

func verifiedPass(t *testing.T, id string) {
	t.Helper()
	ref := eventlog.TaskRef{TaskID: id, RunID: "r-" + id}
	emitT(t,
		em("task_queued", eventlog.TaskRef{TaskID: id, Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: ref}),
		em("submitted", eventlog.RunData{TaskRef: ref}),
		em("verified_pass", eventlog.RunData{TaskRef: ref}),
	)
}

// execEffect records an executed effect of kind for id (a verified_pass task becomes released).
func execEffect(t *testing.T, id, kind string) {
	t.Helper()
	d := eventlog.EffectData{EffectID: kind + "-" + id, Kind: kind, TaskRef: eventlog.TaskRef{TaskID: id}, Base: "main"}
	emitT(t, em("effect_proposed", d), em("effect_executed", d))
}

// releaseWith makes every release step push a commit to origin/main and record id's merge
// (executed git.merge_pr) the way a real release does; then returns err.
func (e *ckEnv) releaseWith(t *testing.T, kind string, err error) {
	t.Helper()
	e.d.release = func(args []string, _, _ io.Writer) error {
		id := args[0]
		e.adv[id] = e.advance(t, "main", id+".txt")
		execEffect(t, id, kind)
		return err
	}
}

// terminalRelease is `efk release --confirm` from a terminal: origin advances, the merge is recorded.
func (e *ckEnv) terminalRelease(t *testing.T, id string) {
	t.Helper()
	e.adv[id] = e.advance(t, "main", id+".txt")
	verifiedPass(t, id)
	execEffect(t, id, MergeKind)
}

func ckWant(step string, kv ...any) map[string]any {
	m := map[string]any{"step": step}
	for i := 0; i < len(kv); i += 2 {
		m[kv[i].(string)] = kv[i+1]
	}
	b, _ := json.Marshal(m)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return out
}

// ck returns every checkout_* line logged so far, decoded, without ts.
func (e *ckEnv) ck(t *testing.T) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(e.logs.String()), "\n") {
		if l == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("log line %q: %v", l, err)
		}
		if s, _ := m["step"].(string); strings.HasPrefix(s, "checkout_") {
			delete(m, "ts")
			out = append(out, m)
		}
	}
	return out
}

// wantCk asserts the checkout_* lines are exactly want, each complete. A want detail that ends
// in "…" matches by prefix (git's own message text follows).
func (e *ckEnv) wantCk(t *testing.T, want ...map[string]any) {
	t.Helper()
	got := e.ck(t)
	if len(got) != len(want) {
		t.Fatalf("checkout lines = %v, want %v", got, want)
	}
	for i := range want {
		g, w := map[string]any{}, map[string]any{}
		for k, v := range got[i] {
			g[k] = v
		}
		for k, v := range want[i] {
			w[k] = v
		}
		if ws, ok := w["detail"].(string); ok && strings.HasSuffix(ws, "…") {
			gs, _ := g["detail"].(string)
			if !strings.HasPrefix(gs, strings.TrimSuffix(ws, "…")) {
				t.Fatalf("line %d detail = %q, want prefix %q", i, gs, ws)
			}
			delete(g, "detail")
			delete(w, "detail")
		}
		if !reflect.DeepEqual(g, w) {
			t.Fatalf("line %d = %v, want %v", i, got[i], want[i])
		}
	}
}

func (e *ckEnv) synced(t *testing.T, old, now string, released ...string) map[string]any {
	return ckWant("checkout_synced", "branch", "main", "old_head", short(old), "new_head", short(now), "released", released)
}

func (e *ckEnv) skipped(reason, detail, branch string, released ...string) map[string]any {
	kv := []any{"reason", reason, "detail", detail, "released", released}
	if branch != "" {
		kv = append(kv, "branch", branch)
	}
	return ckWant("checkout_sync_skipped", kv...)
}

// writeHook writes the post-merge hook into the checkout's .git/hooks without pinning it.
func (e *ckEnv) writeHook(t *testing.T, body string) string {
	t.Helper()
	p := filepath.Join(e.root, ".git", "hooks", "post-merge")
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

// installHook writes the post-merge hook and pins it (and the current git config) as a human's
// `efk git pin` would.
func (e *ckEnv) installHook(t *testing.T, body string) string {
	t.Helper()
	p := e.writeHook(t, body)
	e.pin(t)
	return p
}

// pin emits git_pinned for the checkout's current git config and post-merge hook.
func (e *ckEnv) pin(t *testing.T) {
	t.Helper()
	cfg, err := gitConfigDigest(context.Background(), "", "-C", e.root)
	if err != nil {
		t.Fatal(err)
	}
	hook, err := hookDigest(filepath.Join(e.root, ".git", "hooks", "post-merge"))
	if err != nil {
		t.Fatal(err)
	}
	emitT(t, em("git_pinned", eventlog.GitPinData{ConfigSHA256: cfg, PostMergeSHA256: hook}))
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestCheckoutSyncReleaseInLaterTick(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	e.tick(t)
	e.wantCk(t)
	verifiedPass(t, "s.a")
	e.releaseWith(t, MergeKind, nil)
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"))
	if e.co(t) != e.adv["s.a"] || e.co(t) != e.origin(t) {
		t.Fatalf("HEAD %s, want %s", e.co(t), e.adv["s.a"])
	}
}

func TestCheckoutSyncBaselineSyncsNothing(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	e.terminalRelease(t, "old.a")
	e.terminalRelease(t, "old.b")
	e.start(t) // a (re)started daemon: both merges are baseline
	e.tick(t)
	e.tick(t)
	e.wantCk(t)
	if e.co(t) != old {
		t.Fatalf("HEAD moved to %s", e.co(t))
	}
}

func TestCheckoutSyncMergeBetweenBaselineAndFirstTick(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	e.terminalRelease(t, "b.a") // the release seam called between the baseline and the first tick
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["b.a"], "b.a"))
	e.tick(t) // each merge triggers at most one sync
	e.wantCk(t, e.synced(t, old, e.adv["b.a"], "b.a"))
}

func TestCheckoutSyncOnceRunDoesNotSyncLateTerminalRelease(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	queue(t, "t.a")
	once := false
	e.d.worker = func(tk *board.Task, ws string) (map[string]any, error) {
		if !once { // a terminal `efk release --confirm` while the --once tick runs
			once = true
			e.terminalRelease(t, "term")
		}
		return nil, nil
	}
	e.start(t)
	e.tick(t) // the first process: its tick start has not seen "term"
	e.wantCk(t)
	e.start(t) // the next process: "term" is in its baseline
	e.tick(t)
	e.wantCk(t)
	if e.co(t) != old {
		t.Fatalf("HEAD moved to %s", e.co(t))
	}
	verifiedPass(t, "u.a")
	e.releaseWith(t, MergeKind, nil)
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["u.a"], "u.a"))
	if e.co(t) != e.origin(t) || e.co(t) != e.adv["u.a"] {
		t.Fatalf("HEAD %s, origin/main %s", e.co(t), e.origin(t))
	}
	if !e.isAncestorCo(t, e.adv["term"]) {
		t.Fatal("the terminal merge was not fast-forwarded past")
	}
}

func (e *ckEnv) isAncestorCo(t *testing.T, sha string) bool {
	t.Helper()
	_, err := gitRunExec("git", "merge-base", "--is-ancestor", sha, "HEAD")
	return err == nil
}

func TestCheckoutSyncReleaseErrorStillSyncsBeforeLaterStart(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	verifiedPass(t, "s.a")
	queue(t, "s.z") // no dependencies; sorts after the released task
	e.releaseWith(t, MergeKind, errors.New("boom after the merge"))
	e.d.worker = func(tk *board.Task, ws string) (map[string]any, error) {
		e.wsHeads[tk.TaskID] = gitIn(t, ws, "rev-parse", "HEAD")
		return nil, nil
	}
	e.start(t)
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"))
	if e.wsHeads["s.z"] != e.adv["s.a"] {
		t.Fatalf("s.z worktree at %s, want %s", e.wsHeads["s.z"], e.adv["s.a"])
	}
}

func TestCheckoutSyncLaterStartBuildsFromNewHead(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	verifiedPass(t, "s.a")
	queue(t, "s.z")
	e.releaseWith(t, MergeKind, nil)
	e.d.worker = func(tk *board.Task, ws string) (map[string]any, error) {
		e.wsHeads[tk.TaskID] = gitIn(t, ws, "rev-parse", "HEAD")
		return nil, nil
	}
	e.start(t)
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"))
	if e.wsHeads["s.z"] != e.adv["s.a"] {
		t.Fatalf("s.z worktree at %s, want %s", e.wsHeads["s.z"], e.adv["s.a"])
	}
}

func TestCheckoutSyncOnceOwnReleaseRunsHook(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	marker := filepath.Join(t.TempDir(), "marker")
	hook := e.installHook(t, "#!/bin/sh\n{ pwd; echo \"$1\"; } > '"+marker+"'\necho ran\n")
	verifiedPass(t, "s.a")
	e.releaseWith(t, MergeKind, nil)
	e.start(t)
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"),
		ckWant("checkout_hook", "hook", hook, "exit_code", 0, "output", "ran"))
	if got := readFile(t, marker); got != e.root+"\n0\n" {
		t.Fatalf("marker = %q, want repo root %q and argument 0", got, e.root)
	}
	if e.co(t) != e.adv["s.a"] {
		t.Fatal("not fast-forwarded")
	}
}

func TestCheckoutSyncBaselineBoardReadFailureStopsDaemon(t *testing.T) {
	e := ckSetup(t)
	f, err := os.OpenFile(".factory/events.jsonl", os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("not json\n")
	_ = f.Close()
	dir := filepath.Join(e.root, ".factory")
	t.Chdir(t.TempDir())
	c, out, errs := run(t, nil, "daemon", "--once", "--dir", dir)
	if c == 0 || !strings.Contains(errs, "EVENT_LOG_CORRUPT") {
		t.Fatalf("exit %d stderr %q", c, errs)
	}
	if strings.Contains(out, `"step"`) {
		t.Fatalf("the daemon swept or ticked: %s", out)
	}
}

func TestCheckoutSyncMergeOutsideDaemonSyncsNextTick(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	e.tick(t)
	e.terminalRelease(t, "o.a")
	e.wantCk(t)
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["o.a"], "o.a"))
}

func TestCheckoutSyncReleaseWithoutMergeEffectDoesNotSync(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	verifiedPass(t, "s.a")
	e.releaseWith(t, "gh.pr_create", nil) // released, but no git.merge_pr effect
	e.tick(t)
	if tk := task(t, "s.a"); tk.Status != board.StatusReleased {
		t.Fatalf("seed: %+v", tk)
	}
	e.tick(t)
	e.wantCk(t)
	if e.co(t) != old {
		t.Fatal("HEAD moved")
	}
}

func TestCheckoutSyncTwoOwnReleasesTwoLines(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	verifiedPass(t, "s.a")
	verifiedPass(t, "s.b")
	e.releaseWith(t, MergeKind, nil)
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"), e.synced(t, e.adv["s.a"], e.adv["s.b"], "s.b"))
}

func TestCheckoutSyncMergesFoundTogetherShareOneSync(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	e.terminalRelease(t, "m.b")
	e.terminalRelease(t, "m.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["m.a"], "m.a", "m.b"))
	if e.adv["m.a"] != e.origin(t) {
		t.Fatal("setup")
	}
}

func TestCheckoutSyncChangedBeforeFastForward(t *testing.T) {
	for _, c := range []struct {
		name, detail string
		seam         func(t *testing.T, e *ckEnv)
	}{
		{"branch", "branch develop", func(t *testing.T, e *ckEnv) { gitIn(t, ".", "checkout", "-q", "develop") }},
		{"tracked file", " M .gitignore", func(t *testing.T, e *ckEnv) {
			_ = os.WriteFile(".gitignore", []byte(".factory/\n.worktrees/\n# edit\n"), 0o644)
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := ckSetup(t)
			old := e.co(t)
			var afterSeam string
			checkoutBeforeMerge = func() { c.seam(t, e); afterSeam = e.co(t) }
			e.terminalRelease(t, "c.a")
			e.tick(t)
			e.wantCk(t, e.skipped("checkout_changed", c.detail, "main", "c.a"))
			if e.co(t) != afterSeam || gitIn(t, ".", "rev-parse", "main") != old {
				t.Fatalf("HEAD moved to %s", e.co(t))
			}
		})
	}
	t.Run("head", func(t *testing.T) {
		e := ckSetup(t)
		var moved string
		checkoutBeforeMerge = func() { gitIn(t, ".", "commit", "-q", "--allow-empty", "-m", "raced"); moved = e.co(t) }
		e.terminalRelease(t, "c.a")
		e.tick(t)
		e.wantCk(t, e.skipped("checkout_changed", "head "+short(moved), "main", "c.a"))
		if e.co(t) != moved {
			t.Fatal("HEAD moved by the sync")
		}
	})
}

func TestCheckoutSyncChangedBeforeHook(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	marker := filepath.Join(t.TempDir(), "marker")
	hook := e.installHook(t, "#!/bin/sh\necho ran > '"+marker+"'\n")
	checkoutBeforeHook = func() {
		_ = os.WriteFile(".gitignore", []byte(".factory/\n.worktrees/\n# edit\n"), 0o644)
	}
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"),
		ckWant("checkout_hook", "hook", hook, "reason", "checkout_changed", "detail", " M .gitignore", "output", ""))
	if e.co(t) != e.adv["c.a"] {
		t.Fatal("fast-forward did not stand")
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the hook ran")
	}
}

func TestCheckoutSyncCleanCommitBeforeHook(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	marker := filepath.Join(t.TempDir(), "marker")
	hook := e.installHook(t, "#!/bin/sh\necho ran > '"+marker+"'\n")
	var moved string
	checkoutBeforeHook = func() { // a clean commit: the tree stays clean, HEAD is no longer the fast-forwarded commit
		gitIn(t, ".", "commit", "-q", "--allow-empty", "-m", "raced")
		moved = e.co(t)
	}
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"),
		ckWant("checkout_hook", "hook", hook, "reason", "checkout_changed", "detail", "head "+short(moved), "output", ""))
	if e.co(t) != moved || gitIn(t, ".", "status", "--porcelain") != "" {
		t.Fatal("checkout moved or dirty")
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the hook ran")
	}
}

// A task whose merge a crash left in flight (verified_pass, merge attempted, not yet executed) is not
// in the baseline; the next release step settles it (effect.Recover runs inside `efk release`), and the
// sync follows once, before a later task gets its worktree.
func TestCheckoutSyncCrashSettledMergeSyncsOnce(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	verifiedPass(t, "s.a")
	d := eventlog.EffectData{EffectID: "merge-s.a", Kind: MergeKind, TaskRef: eventlog.TaskRef{TaskID: "s.a"}, Base: "main"}
	emitT(t, em("effect_proposed", d), em("effect_approved", eventlog.EffectData{EffectID: "merge-s.a", Attempting: true}))
	queue(t, "s.z")
	e.d.release = func(args []string, _, _ io.Writer) error { // what effect.Recover does inside the release verb
		e.adv[args[0]] = e.advance(t, "main", args[0]+".txt")
		emitT(t, em("effect_executed", d))
		return nil
	}
	e.d.worker = func(tk *board.Task, ws string) (map[string]any, error) {
		e.wsHeads[tk.TaskID] = gitIn(t, ws, "rev-parse", "HEAD")
		return nil, nil
	}
	e.start(t) // the baseline: no executed merge yet
	e.tick(t)
	if tk := task(t, "s.a"); tk.Status != board.StatusReleased {
		t.Fatalf("seed: %+v", tk)
	}
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"))
	if e.wsHeads["s.z"] != e.adv["s.a"] {
		t.Fatalf("s.z worktree at %s, want %s", e.wsHeads["s.z"], e.adv["s.a"])
	}
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"))
}

// A board read that fails right after a release fails the tick and leaves the seen set alone: the
// next tick syncs the same merge exactly once.
func TestCheckoutSyncBoardReadFailureAtTriggerPoint(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	verifiedPass(t, "s.a")
	e.releaseWith(t, MergeKind, nil)
	fail := true
	checkoutBoard = func(ctx context.Context, d *daemon) (board.Board, error) {
		if fail {
			fail = false
			return board.Board{}, errors.New("board unreadable")
		}
		return d.e.store().Board(ctx)
	}
	var err error
	e.outside(t, func() { err = e.d.tick(context.Background()) })
	if err == nil || !strings.Contains(err.Error(), "board unreadable") {
		t.Fatalf("tick error = %v", err)
	}
	e.wantCk(t)
	if len(e.d.seen) != 0 {
		t.Fatalf("seen set changed: %v", e.d.seen)
	}
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"))
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["s.a"], "s.a"))
}

func TestCheckoutSyncGuards(t *testing.T) {
	cases := []struct {
		name   string
		reason string
		branch string
		detail string
		setup  func(t *testing.T, e *ckEnv)
	}{
		{"detached", "detached", "", "", func(t *testing.T, e *ckEnv) { gitIn(t, ".", "checkout", "-q", "--detach") }},
		{"not_base_branch", "not_base_branch", "develop", "", func(t *testing.T, e *ckEnv) { gitIn(t, ".", "checkout", "-q", "develop") }},
		{"dirty", "dirty", "main", " M .gitignore", func(t *testing.T, e *ckEnv) {
			_ = os.WriteFile(".gitignore", []byte(".factory/\n.worktrees/\n# edit\n"), 0o644)
		}},
		{"local_commits", "local_commits", "main", "1", func(t *testing.T, e *ckEnv) {
			gitIn(t, ".", "commit", "-q", "--allow-empty", "-m", "local")
		}},
		{"merge_failed", "merge_failed", "main", "-c core.hooksPath=/dev/null merge --ff-only origin/main: error: The following untracked working tree files would be overwritten by merge…", func(t *testing.T, e *ckEnv) {
			_ = os.WriteFile("c.a.txt", []byte("mine\n"), 0o644) // the file the release pushes
		}},
		{"git_failed", "git_failed", "main", "status --porcelain --untracked-files=no: boom", func(t *testing.T, e *ckEnv) {
			real := gitRun
			gitRun = func(name string, args ...string) ([]byte, error) {
				if gitVerb(args) == "status" {
					return []byte("boom\nsecond line"), errors.New("exit status 128")
				}
				return real(name, args...)
			}
		}},
		{"fetch_failed", "fetch_failed", "main", "fetch origin main: …", func(t *testing.T, e *ckEnv) {
			gitIn(t, ".", "remote", "set-url", "origin", filepath.Join(t.TempDir(), "missing"))
			e.pin(t) // a human re-pinned: the config is not what fails here
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := ckSetup(t)
			marker := filepath.Join(t.TempDir(), "marker")
			e.installHook(t, "#!/bin/sh\necho ran > '"+marker+"'\n")
			c.setup(t, e)
			beforeHead := e.co(t)
			beforeStatus := gitIn(t, ".", "status", "--porcelain")
			beforeTree := readFile(t, ".gitignore")
			e.terminalRelease(t, "c.a")
			e.tick(t)
			e.wantCk(t, e.skipped(c.reason, c.detail, c.branch, "c.a"))
			if e.co(t) != beforeHead || readFile(t, ".gitignore") != beforeTree {
				t.Fatalf("checkout changed: HEAD %s -> %s", beforeHead, e.co(t))
			}
			if got := gitIn(t, ".", "status", "--porcelain"); got != beforeStatus {
				t.Fatalf("status %q -> %q", beforeStatus, got)
			}
			if _, err := os.Stat(marker); err == nil {
				t.Fatal("hook ran after a skipped sync")
			}
		})
	}
}

func TestCheckoutSyncUntrackedFileDoesNotBlock(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	if err := os.WriteFile("scratch.txt", []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	before := gitIn(t, ".", "status", "--porcelain")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"))
	if after := gitIn(t, ".", "status", "--porcelain"); after != before || before != "?? scratch.txt" {
		t.Fatalf("status before %q after %q", before, after)
	}
}

// setSyncCheckout edits the file only: sdlc.sync_checkout is operational, the file wins without an apply.
func setSyncCheckout(t *testing.T, on bool) {
	t.Helper()
	b, _ := os.ReadFile(".factory/efk.yaml")
	s := string(b)
	i := strings.Index(s, "sdlc:")
	body := "sdlc:\n  repos: [o/r]\n  base_branches: [main]\n  sync_checkout: " + strconv.FormatBool(on) + "\n"
	if err := os.WriteFile(".factory/efk.yaml", []byte(s[:i]+body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestCheckoutSyncSwitchOff(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	setSyncCheckout(t, false)
	e.terminalRelease(t, "f.a")
	e.tick(t)
	verifiedPass(t, "f.b")
	e.releaseWith(t, MergeKind, nil)
	e.tick(t)
	e.wantCk(t)
	setSyncCheckout(t, true)
	e.tick(t) // turning it back on does not catch up
	e.wantCk(t)
	if e.co(t) != old {
		t.Fatal("HEAD moved while off")
	}
	verifiedPass(t, "f.c")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["f.c"], "f.c"))
}

func TestCheckoutSyncNoOrigin(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	gitIn(t, ".", "remote", "remove", "origin")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t)
	if e.co(t) != old {
		t.Fatal("HEAD moved")
	}
}

func TestCheckoutSyncNothingToDoIsSilent(t *testing.T) {
	e := ckSetup(t)
	e.installHook(t, "#!/bin/sh\nexit 1\n")
	verifiedPass(t, "s.a")
	e.d.release = func(args []string, _, _ io.Writer) error { execEffect(t, args[0], MergeKind); return nil }
	e.tick(t) // merged on GitHub, origin has nothing new: HEAD equals origin/main
	e.wantCk(t)
}

func TestCheckoutSyncHookRunsFromRootWithArgumentZero(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	marker := filepath.Join(t.TempDir(), "marker")
	hook := e.installHook(t, "#!/bin/sh\n{ pwd; echo \"$1\"; } > '"+marker+"'\necho out; echo err >&2\n")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"),
		ckWant("checkout_hook", "hook", hook, "exit_code", 0, "output", "out\nerr"))
	if got := readFile(t, marker); got != e.root+"\n0\n" {
		t.Fatalf("marker = %q", got)
	}
}

func TestCheckoutSyncNonExecutableHookDoesNotRun(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	marker := filepath.Join(t.TempDir(), "marker")
	hook := e.installHook(t, "#!/bin/sh\necho ran > '"+marker+"'\n")
	if err := os.Chmod(hook, 0o644); err != nil {
		t.Fatal(err)
	}
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"))
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("a non-executable hook ran")
	}
}

// core.hooksPath is never honored: the pinned <git-common-dir>/hooks/post-merge runs, the hook a
// worker pointed core.hooksPath at does not.
func TestCheckoutSyncIgnoresHooksPath(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	dir := t.TempDir()
	marker := filepath.Join(t.TempDir(), "marker")
	other := filepath.Join(t.TempDir(), "gitdir-hook-ran")
	if err := os.WriteFile(filepath.Join(dir, "post-merge"), []byte("#!/bin/sh\necho ran > '"+marker+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	gitIn(t, ".", "config", "core.hooksPath", dir)
	hook := e.installHook(t, "#!/bin/sh\necho ran > '"+other+"'\n")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"), ckWant("checkout_hook", "hook", hook, "exit_code", 0, "output", ""))
	if _, err := os.Stat(other); err != nil {
		t.Fatal("the pinned .git/hooks hook did not run")
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the core.hooksPath hook ran")
	}
}

// A hook nobody pinned never runs (HOOK_CHANGED); the fast-forward stands.
func TestCheckoutSyncUnpinnedHookRefused(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	marker := filepath.Join(t.TempDir(), "marker")
	hook := e.writeHook(t, "#!/bin/sh\necho ran > '"+marker+"'\n")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"),
		ckWant("checkout_hook", "hook", hook, "reason", "HOOK_CHANGED", "detail", "post-merge hook is not pinned; review it, then run `efk git pin`", "output", ""))
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("an unpinned hook ran")
	}
	if e.co(t) != e.adv["c.a"] {
		t.Fatal("fast-forward did not stand")
	}
}

// A hook edited after the pin never runs.
func TestCheckoutSyncModifiedHookRefused(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	marker := filepath.Join(t.TempDir(), "marker")
	e.installHook(t, "#!/bin/sh\nexit 0\n")
	hook := e.writeHook(t, "#!/bin/sh\necho ran > '"+marker+"'\n")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"),
		ckWant("checkout_hook", "hook", hook, "reason", "HOOK_CHANGED", "detail", "post-merge hook is not the pinned one; review it, then run `efk git pin`", "output", ""))
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("a modified hook ran")
	}
}

func TestCheckoutSyncHookStartFailed(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	hook := e.installHook(t, "#!/nonexistent/interpreter\n")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"),
		ckWant("checkout_hook", "hook", hook, "reason", "start_failed", "detail", "fork/exec "+hook+": …", "output", ""))
	if e.co(t) != e.adv["c.a"] {
		t.Fatal("fast-forward did not stand")
	}
	n := len(e.ck(t))
	e.tick(t)
	if len(e.ck(t)) != n {
		t.Fatal("the next tick ran the hook")
	}
}

func TestCheckoutSyncHookExitCode(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	hook := e.installHook(t, "#!/bin/sh\necho known output\nexit 7\n")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"),
		ckWant("checkout_hook", "hook", hook, "exit_code", 7, "output", "known output"))
	if e.co(t) != e.adv["c.a"] || gitIn(t, ".", "status", "--porcelain") != "" {
		t.Fatal("checkout not clean at the fast-forwarded commit")
	}
	n := len(e.ck(t))
	e.tick(t)
	if len(e.ck(t)) != n {
		t.Fatal("the next tick ran the hook")
	}
}

func TestCheckoutSyncHookOutputTail(t *testing.T) {
	e := ckSetup(t)
	pad := strings.Repeat("x", 85)
	e.installHook(t, "#!/bin/sh\ni=1\nwhile [ $i -lt 50 ]; do printf 'line %02d "+pad+"\\n' $i; i=$((i+1)); done\nprintf 'line 50 "+pad+"'\n")
	e.terminalRelease(t, "c.a")
	e.tick(t)
	var out string
	for _, l := range e.ck(t) {
		if l["step"] == "checkout_hook" {
			out, _ = l["output"].(string)
		}
	}
	var want []string
	for i := 31; i <= 50; i++ {
		want = append(want, fmt.Sprintf("line %02d %s", i, pad))
	}
	if out != strings.Join(want, "\n") || len(out) > 2048 {
		t.Fatalf("output (%d bytes) = %q", len(out), out)
	}
}

func TestTailBufBounds(t *testing.T) {
	var b tailBuf
	for i := 0; i < 5000; i++ {
		fmt.Fprintf(&b, "%d\n", i)
	}
	lines := strings.Split(b.String(), "\n")
	if len(lines) != 20 || lines[19] != "4999" || lines[0] != "4980" || len(b.b) > 2*hookTailBytes {
		t.Fatalf("%v (kept %d bytes)", lines, len(b.b))
	}
	var long tailBuf
	_, _ = long.Write(bytes.Repeat([]byte("y"), 10000))
	if s := long.String(); len(s) != 2048 {
		t.Fatalf("one huge line kept %d bytes", len(s))
	}
}

package cli

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func gitIn(t *testing.T, dir string, args ...string) string {
	t.Helper()
	c := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"}, args...)...)
	b, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, b)
	}
	return strings.TrimSpace(string(b))
}

type syncEnv struct {
	d      *daemon
	logs   *bytes.Buffer
	ws     string
	remote string
	ran    int
}

// syncSetup builds a factory with origin (main + develop), a queued task r.a and its existing
// worktree on efk/r.a (a retry).
func syncSetup(t *testing.T, deps ...string) *syncEnv {
	t.Helper()
	// The daemon's own merge commits (syncRetryBase, syncTaskBranch) use the ambient git
	// identity. Hosted CI runners have none, so pin one instead of relying on ~/.gitconfig.
	for k, v := range map[string]string{"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"} {
		t.Setenv(k, v)
	}
	reg, remote := daemonSetup(t, "AUTO")
	gitT(t, "push", "-q", "origin", "main")
	gitT(t, "branch", "develop")
	gitT(t, "push", "-q", "origin", "develop")
	root, _ := filepath.Abs(".")
	e := &syncEnv{logs: &bytes.Buffer{}, remote: remote, ws: filepath.Join(root, ".worktrees", "r.a")}
	if len(deps) > 0 {
		queueDep(t, "r.a", deps...)
	} else {
		queue(t, "r.a")
	}
	gitT(t, "worktree", "add", "-q", "-B", "efk/r.a", e.ws, "main")
	e.d = &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: e.logs, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	e.d.worker = func(*board.Task, string) (map[string]any, error) { e.ran++; return nil, nil }
	return e
}

// advance pushes a new commit on branch to origin from a scratch clone.
func (e *syncEnv) advance(t *testing.T, branch, file string) string {
	t.Helper()
	c := filepath.Join(t.TempDir(), "c")
	gitIn(t, ".", "clone", "-q", e.remote, c)
	gitIn(t, c, "checkout", "-q", branch)
	_ = os.WriteFile(filepath.Join(c, file), []byte("x\n"), 0o644)
	gitIn(t, c, "add", "-A")
	gitIn(t, c, "commit", "-qm", "adv "+file)
	gitIn(t, c, "push", "-q", "origin", branch)
	return gitIn(t, c, "rev-parse", "HEAD")
}

func (e *syncEnv) produce(t *testing.T) error {
	t.Helper()
	tk := task(t, "r.a")
	_, err := e.d.produce(&tk, false)
	return err
}

func (e *syncEnv) head(t *testing.T) string { return gitIn(t, e.ws, "rev-parse", "HEAD") }

func (e *syncEnv) count(step string) int {
	return strings.Count(e.logs.String(), `"step":"`+step+`"`)
}

func (e *syncEnv) isAncestor(t *testing.T, sha string) bool {
	t.Helper()
	return exec.Command("git", "-C", e.ws, "merge-base", "--is-ancestor", sha, "HEAD").Run() == nil
}

func (e *syncEnv) commitOwn(t *testing.T, file string) {
	_ = os.WriteFile(filepath.Join(e.ws, file), []byte("own\n"), 0o644)
	gitIn(t, e.ws, "add", "-A")
	gitIn(t, e.ws, "commit", "-qm", "own")
}

func wantCode(t *testing.T, err error, code string) {
	t.Helper()
	var ee *efkerr.Error
	if !errors.As(err, &ee) || ee.Code != code {
		t.Fatalf("err = %v, want %s", err, code)
	}
}

func applyYAML(t *testing.T, sdlc string) {
	t.Helper()
	b, _ := os.ReadFile(".factory/efk.yaml")
	s := string(b)
	i := strings.Index(s, "sdlc:")
	if err := os.WriteFile(".factory/efk.yaml", []byte(s[:i]+sdlc), 0o644); err != nil {
		t.Fatal(err)
	}
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

func TestRetrySyncMergeAndFastForward(t *testing.T) { // AC-1
	for _, own := range []bool{true, false} {
		e := syncSetup(t)
		if own {
			e.commitOwn(t, "own.txt")
		}
		adv := e.advance(t, "main", "new.txt")
		if err := e.produce(t); err != nil {
			t.Fatal(err)
		}
		if !e.isAncestor(t, adv) || e.ran != 1 || e.count("base_synced") != 1 {
			t.Fatalf("own=%v ancestor=%v ran=%d logs=%s", own, e.isAncestor(t, adv), e.ran, e.logs)
		}
		parents := len(strings.Fields(gitIn(t, e.ws, "rev-list", "--parents", "-n1", "HEAD"))) - 1
		if own && parents != 2 || !own && e.head(t) != adv {
			t.Fatalf("own=%v parents=%d head=%s adv=%s", own, parents, e.head(t), adv)
		}
	}
}

func TestRetrySyncDependentUsesDependencyBase(t *testing.T) { // AC-2
	e := syncSetup(t, "r.d")
	releasedDep(t, "r.d", "develop")
	applyYAML(t, "sdlc:\n  repos: [o/r]\n  base_branches: [main, develop]\n")
	dev := e.advance(t, "develop", "dev.txt")
	mainOnly := e.advance(t, "main", "main.txt")
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if !e.isAncestor(t, dev) || e.isAncestor(t, mainOnly) {
		t.Fatal("dependent did not sync with its dependency base only")
	}
}

func TestRetrySyncNonDependentUsesFirstBase(t *testing.T) { // AC-8
	e := syncSetup(t)
	applyYAML(t, "sdlc:\n  repos: [o/r]\n  base_branches: [develop]\n")
	dev := e.advance(t, "develop", "dev.txt")
	mainOnly := e.advance(t, "main", "main.txt")
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if !e.isAncestor(t, dev) || e.isAncestor(t, mainOnly) {
		t.Fatal("wrong base")
	}
}

func TestRetrySyncEmptyBases(t *testing.T) { // AC-9
	e := syncSetup(t)
	applyYAML(t, "sdlc:\n  repos: [o/r]\n  base_branches: []\n")
	wantCode(t, e.produce(t), "BASE_NOT_ALLOWED")
	if tk := task(t, "r.a"); tk.Status != board.StatusBlockedHuman || e.ran != 0 {
		t.Fatalf("%+v ran=%d", tk, e.ran)
	}
}

func TestRetrySyncDirtySkipsFetch(t *testing.T) { // AC-10, AC-5
	e := syncSetup(t)
	gitIn(t, e.ws, "remote", "set-url", "origin", "/nonexistent/path")
	f := filepath.Join(e.ws, "wip.txt")
	_ = os.WriteFile(f, []byte("wip"), 0o644)
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(f)
	if e.count("base_sync_skipped") != 1 || !strings.Contains(e.logs.String(), `"reason":"dirty"`) || e.ran != 1 || string(b) != "wip" || e.count("base_synced") != 0 {
		t.Fatalf("ran=%d logs=%s", e.ran, e.logs)
	}
}

func TestRetrySyncNonConflictMergeFailure(t *testing.T) { // AC-11
	e := syncSetup(t)
	e.commitOwn(t, "own.txt")
	e.advance(t, "main", "new.txt")
	// A merge that fails without conflicting: the worktree's index is locked. (A pre-merge-commit
	// hook used to do this; kernel git no longer runs hooks.)
	lock := filepath.Join(strings.TrimSpace(gitIn(t, e.ws, "rev-parse", "--absolute-git-dir")), "index.lock")
	if err := os.WriteFile(lock, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(lock) })
	before, st := e.head(t), gitIn(t, e.ws, "status", "--porcelain")
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if e.head(t) != before || gitIn(t, e.ws, "status", "--porcelain") != st || e.count("base_sync_conflict") != 1 || e.ran != 1 ||
		!strings.Contains(e.logs.String(), `"paths":[]`) || !strings.Contains(e.logs.String(), "stderr") {
		t.Fatalf("logs=%s", e.logs)
	}
}

func TestRetrySyncAbortFailure(t *testing.T) { // AC-12
	e := syncSetup(t)
	e.commitOwn(t, "c.txt")
	e.advance(t, "main", "c.txt")
	orig := gitRun
	defer func() { gitRun = orig }()
	gitRun = func(name string, args ...string) ([]byte, error) {
		for _, a := range args {
			if a == "--abort" {
				return []byte("boom"), errors.New("abort failed")
			}
		}
		return orig(name, args...)
	}
	wantCode(t, e.produce(t), "WORKSPACE_FAILED")
	if e.ran != 0 {
		t.Fatal("worker ran")
	}
}

func TestRetrySyncOverridesMergeFFFalse(t *testing.T) { // AC-13
	e := syncSetup(t)
	gitIn(t, e.ws, "config", "merge.ff", "false")
	adv := e.advance(t, "main", "new.txt")
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if e.head(t) != adv {
		t.Fatal("not fast-forwarded")
	}
}

func TestRetrySyncConfigChangedDependent(t *testing.T) { // AC-14
	e := syncSetup(t, "r.d")
	releasedDep(t, "r.d", "develop")
	gitIn(t, e.ws, "remote", "set-url", "origin", "/nonexistent/path")
	applyYAML(t, "sdlc:\n  repos: [o/r]\n  base_branches: [main, develop]\n")
	applyYAML(t, "sdlc:\n  repos: [o/r]\n  base_branches: [main]\n")
	wantCode(t, e.produce(t), "BASE_NOT_ALLOWED")
	if task(t, "r.a").Status != board.StatusBlockedHuman || e.ran != 0 {
		t.Fatal("not blocked")
	}
}

func TestRetrySyncLegacyDependencyUnknown(t *testing.T) { // AC-14b
	e := syncSetup(t, "r.d")
	releasedDep(t, "r.d", "")
	applyYAML(t, "sdlc:\n  repos: [o/r]\n  base_branches: [main, develop]\n")
	wantCode(t, e.produce(t), "DEPENDENCY_BASE_UNKNOWN")
	if task(t, "r.a").Status != board.StatusBlockedHuman || e.ran != 0 {
		t.Fatal("not blocked")
	}
}

func TestRetrySyncEmptyRepos(t *testing.T) { // AC-15
	e := syncSetup(t)
	applyYAML(t, "sdlc:\n  repos: []\n  base_branches: [main]\n")
	orig := gitRun
	defer func() { gitRun = orig }()
	calls := 0
	gitRun = func(name string, args ...string) ([]byte, error) { calls++; return orig(name, args...) }
	wantCode(t, e.produce(t), "REPO_NOT_ALLOWED")
	if calls != 0 || e.ran != 0 || task(t, "r.a").Status != board.StatusBlockedHuman {
		t.Fatalf("calls=%d ran=%d", calls, e.ran)
	}
}

func TestRetrySyncBaseUnchangedAndConflict(t *testing.T) { // AC-3, AC-4
	e := syncSetup(t)
	before := e.head(t)
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if e.head(t) != before || strings.Contains(e.logs.String(), "base_sync") || e.ran != 1 {
		t.Fatal(e.logs.String())
	}
	e.commitOwn(t, "c.txt")
	e.advance(t, "main", "c.txt")
	before, st := e.head(t), gitIn(t, e.ws, "status", "--porcelain")
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if e.head(t) != before || gitIn(t, e.ws, "status", "--porcelain") != st || e.count("base_sync_conflict") != 1 ||
		!strings.Contains(e.logs.String(), `"paths":["c.txt"]`) || e.ran != 2 {
		t.Fatal(e.logs.String())
	}
}

func TestFirstAttemptNoBaseSync(t *testing.T) { // AC-6
	e := syncSetup(t)
	gitT(t, "worktree", "remove", "--force", e.ws)
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(e.logs.String(), "base_") || e.ran != 1 {
		t.Fatal(e.logs.String())
	}
}

// A commit pushed to the task's PR branch (e.g. a human conflict fix) is merged into the reused
// worktree before the base sync, so the retry builds on it instead of the stale local branch.
func TestRetrySyncPullsPushedTaskBranch(t *testing.T) {
	e := syncSetup(t)
	e.commitOwn(t, "own.txt")
	gitIn(t, e.ws, "push", "-q", "origin", "efk/r.a")
	pushed := e.advance(t, "efk/r.a", "fix.txt")
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if !e.isAncestor(t, pushed) || e.ran != 1 || e.count("branch_synced") != 1 {
		t.Fatalf("ancestor=%v ran=%d logs=%s", e.isAncestor(t, pushed), e.ran, e.logs)
	}
}

// No remote task branch (first PR not yet pushed): nothing to pull, no error, no log.
func TestRetrySyncNoRemoteTaskBranch(t *testing.T) {
	e := syncSetup(t)
	before := e.head(t)
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if e.head(t) != before || e.count("branch_synced") != 0 || e.ran != 1 {
		t.Fatalf("head moved or logged: %s", e.logs)
	}
}

// A pushed task-branch commit that conflicts with local work: merge aborted, HEAD and tree
// restored, branch_sync_conflict logged, worker still runs.
func TestRetrySyncTaskBranchConflict(t *testing.T) {
	e := syncSetup(t)
	gitIn(t, e.ws, "push", "-q", "origin", "efk/r.a")
	e.advance(t, "efk/r.a", "c.txt")
	e.commitOwn(t, "c.txt")
	before := e.head(t)
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if e.head(t) != before || gitIn(t, e.ws, "status", "--porcelain") != "" || e.count("branch_sync_conflict") != 1 ||
		e.count("branch_synced") != 0 || e.ran != 1 {
		t.Fatalf("logs=%s", e.logs)
	}
}

// Conflict whose abort cannot restore the worktree fails the run with WORKSPACE_FAILED.
func TestRetrySyncTaskBranchAbortFailure(t *testing.T) {
	e := syncSetup(t)
	gitIn(t, e.ws, "push", "-q", "origin", "efk/r.a")
	e.advance(t, "efk/r.a", "c.txt")
	e.commitOwn(t, "c.txt")
	orig := gitRun
	defer func() { gitRun = orig }()
	gitRun = func(name string, args ...string) ([]byte, error) {
		for _, a := range args {
			if a == "--abort" {
				return []byte("boom"), errors.New("abort failed")
			}
		}
		return orig(name, args...)
	}
	wantCode(t, e.produce(t), "WORKSPACE_FAILED")
	if e.ran != 0 {
		t.Fatal("worker ran")
	}
}

// Remote task branch equal to or behind local HEAD: no merge, no log.
func TestRetrySyncTaskBranchEqualOrBehind(t *testing.T) {
	e := syncSetup(t)
	gitIn(t, e.ws, "push", "-q", "origin", "efk/r.a")
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	e.commitOwn(t, "own.txt")
	before := e.head(t)
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if e.head(t) != before || strings.Contains(e.logs.String(), "branch_sync") || e.ran != 2 {
		t.Fatalf("logs=%s", e.logs)
	}
}

// Unreachable origin: FETCH_FAILED, worker does not run.
func TestRetrySyncTaskBranchFetchFailure(t *testing.T) {
	e := syncSetup(t)
	gitIn(t, e.ws, "remote", "set-url", "origin", "/nonexistent/path")
	wantCode(t, e.produce(t), "FETCH_FAILED")
	if e.ran != 0 {
		t.Fatal("worker ran")
	}
}

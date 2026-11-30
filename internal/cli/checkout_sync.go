package cli

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
)

// Checkout sync: after an EFK merge the daemon fast-forwards the factory checkout's branch to
// origin and runs the post-merge hook (which git skips here: the merge happened on GitHub).
// Only a fast-forward of the branch already checked out, only when it is an applied base branch,
// clean and not ahead. No checkout, reset, rebase, stash, merge commit or push.

var (
	// checkoutHookTimeout bounds one hook run; its process group is killed after it.
	checkoutHookTimeout = 10 * time.Minute
	// checkoutBeforeMerge and checkoutBeforeHook are test seams: they run right before the
	// re-check that precedes the fast-forward and the hook.
	checkoutBeforeMerge func()
	checkoutBeforeHook  func()
	// checkoutBoard reads the board right after a release step (test seam).
	checkoutBoard = func(ctx context.Context, d *daemon) (board.Board, error) { return d.e.store().Board(ctx) }
)

const (
	hookTailLines = 20
	hookTailBytes = 2048
)

// efkMerges maps the id of every executed git.merge_pr effect of a released task to that task.
// only, when set, restricts the result to one task.
func efkMerges(b board.Board, only string) map[string]string {
	m := map[string]string{}
	for eid, ef := range b.Effects {
		if ef == nil || ef.Kind != MergeKind || ef.Status != board.EffectExecuted || ef.TaskID == "" {
			continue
		}
		if only != "" && ef.TaskID != only {
			continue
		}
		if t := b.Tasks[ef.TaskID]; t != nil && t.Status == board.StatusReleased {
			m[eid] = ef.TaskID
		}
	}
	return m
}

// recordBaseline marks every EFK merge already on the board as seen: starting a daemon never
// syncs for old merges. A board read that fails stops the daemon.
func (d *daemon) recordBaseline(ctx context.Context) error {
	b, err := d.e.store().Board(ctx)
	if err != nil {
		return err
	}
	if d.seen == nil {
		d.seen = map[string]bool{}
	}
	for eid := range efkMerges(b, "") {
		d.seen[eid] = true
	}
	return nil
}

// unseenMerges marks the EFK merges of b the seen set lacks as seen (before any sync is
// attempted or suppressed) and returns their task ids, sorted.
func (d *daemon) unseenMerges(b board.Board, only string) []string {
	if d.seen == nil {
		d.seen = map[string]bool{}
	}
	set := map[string]bool{}
	for eid, id := range efkMerges(b, only) {
		if d.seen[eid] {
			continue
		}
		d.seen[eid] = true
		set[id] = true
	}
	ids := make([]string, 0, len(set))
	for id := range set {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// syncNewMerges runs at the start of a tick on its freshly read board: one sync for the EFK
// merges released outside this daemon since the last look.
func (d *daemon) syncNewMerges(ctx context.Context, b board.Board) error {
	if ids := d.unseenMerges(b, ""); len(ids) > 0 {
		return d.checkoutSync(ctx, ids)
	}
	return nil
}

// syncAfterRelease runs right after a release step, whatever the release call returned: it
// reads the board, and a task that is now an EFK merge syncs the checkout on its own.
func (d *daemon) syncAfterRelease(ctx context.Context, id string) error {
	b, err := checkoutBoard(ctx, d)
	if err != nil {
		return err
	}
	if ids := d.unseenMerges(b, id); len(ids) > 0 {
		return d.checkoutSync(ctx, ids)
	}
	return nil
}

// gitErr is a git command that failed in a way the sync does not name.
type gitErr struct {
	args []string
	out  string
}

func (g *gitErr) detail() string {
	s := strings.Join(g.args, " ")
	if f := ckFirst(g.out); f != "" {
		s += ": " + f
	}
	return s
}

func ckFirst(s string) string {
	s = strings.TrimLeft(s, "\r\n")
	s, _, _ = strings.Cut(s, "\n")
	return strings.TrimRight(s, "\r")
}

// ckGit runs git in the factory checkout (`git -C <root> ...`), never in the process's working
// directory. A failure's gitErr names the arguments without the -C.
func (d *daemon) ckGit(args ...string) (string, *gitErr, error) {
	out, err := gitRun("git", append([]string{"-C", repoRoot(d.e.dir)}, args...)...)
	if err != nil {
		return string(out), &gitErr{args: args, out: string(out)}, err
	}
	return string(out), nil, nil
}

// ckState reads the branch ("" when detached), HEAD and the first line of the tracked
// porcelain status.
func (d *daemon) ckState() (branch, head, dirty string, ge *gitErr) {
	out, ge, err := d.ckGit("symbolic-ref", "--short", "-q", "HEAD")
	if err != nil {
		var ee *exec.ExitError
		if !(errors.As(err, &ee) && ee.ExitCode() == 1 && strings.TrimSpace(out) == "") {
			return "", "", "", ge
		}
	}
	branch = strings.TrimSpace(out)
	if out, ge, err = d.ckGit("rev-parse", "HEAD"); err != nil {
		return "", "", "", ge
	}
	head = strings.TrimSpace(out)
	if out, ge, err = d.ckGit("status", "--porcelain", "--untracked-files=no"); err != nil {
		return "", "", "", ge
	}
	if strings.TrimSpace(out) != "" {
		dirty = ckFirst(out)
	}
	return branch, head, dirty, nil
}

// changed says what differs from the state the guards saw, or "".
func changed(branch, head, nbranch, nhead, ndirty string) string {
	switch {
	case nbranch != branch:
		if nbranch == "" {
			return "branch (detached)"
		}
		return "branch " + nbranch
	case head != "" && nhead != head:
		return "head " + short(nhead)
	case ndirty != "":
		return ndirty
	}
	return ""
}

// checkoutSync fast-forwards the factory checkout (repoRoot of the factory dir) when every
// guard holds, then runs the post-merge hook. Nothing is logged when there is nothing to do.
func (d *daemon) checkoutSync(ctx context.Context, released []string) error {
	if ctx.Err() != nil {
		return nil
	}
	file, applied, _, err := d.e.load(ctx)
	if err != nil {
		return err
	}
	if eff, _, err := config.Effective(file, applied, nil); err == nil && eff.SDLC.SyncCheckout != nil && !*eff.SDLC.SyncCheckout {
		return nil
	}
	var bases []string
	if applied != nil {
		bases = applied.SDLC.BaseBranches
	}
	var branch string
	skip := func(reason, detail string) {
		f := map[string]any{"reason": reason, "detail": detail, "released": released}
		if reason != "detached" {
			f["branch"] = branch
		}
		d.logGlobal("checkout_sync_skipped", f)
	}
	failed := func(ge *gitErr) { skip("git_failed", ge.detail()) }

	if out, _, err := d.ckGit("rev-parse", "--is-inside-work-tree"); err != nil || strings.TrimSpace(out) != "true" {
		return nil
	}
	if _, _, err := d.ckGit("remote", "get-url", "origin"); err != nil {
		return nil
	}
	out, ge, err := d.ckGit("symbolic-ref", "--short", "-q", "HEAD")
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) && ee.ExitCode() == 1 && strings.TrimSpace(out) == "" {
			skip("detached", "")
		} else {
			failed(ge)
		}
		return nil
	}
	branch = strings.TrimSpace(out)
	isBase := false
	for _, b := range bases {
		if b == branch {
			isBase = true
		}
	}
	if !isBase {
		skip("not_base_branch", "")
		return nil
	}
	if out, ge, err = d.ckGit("status", "--porcelain", "--untracked-files=no"); err != nil {
		failed(ge)
		return nil
	}
	if strings.TrimSpace(out) != "" {
		skip("dirty", ckFirst(out))
		return nil
	}
	if _, ge, err = d.ckGit("fetch", "origin", branch); err != nil {
		skip("fetch_failed", ge.detail())
		return nil
	}
	ref := "origin/" + branch
	if out, ge, err = d.ckGit("rev-list", "--count", ref+"..HEAD"); err != nil {
		failed(ge)
		return nil
	}
	n, perr := strconv.Atoi(strings.TrimSpace(out))
	if perr != nil {
		failed(&gitErr{args: []string{"rev-list", "--count", ref + "..HEAD"}, out: out})
		return nil
	}
	if n > 0 {
		skip("local_commits", strconv.Itoa(n))
		return nil
	}
	if out, ge, err = d.ckGit("rev-parse", "HEAD"); err != nil {
		failed(ge)
		return nil
	}
	oldHead := strings.TrimSpace(out)
	if out, ge, err = d.ckGit("rev-parse", ref); err != nil {
		failed(ge)
		return nil
	}
	newHead := strings.TrimSpace(out)
	if oldHead == newHead {
		return nil
	}
	if checkoutBeforeMerge != nil {
		checkoutBeforeMerge()
	}
	nb, nh, nd, ge := d.ckState()
	if ge != nil {
		failed(ge)
		return nil
	}
	if c := changed(branch, oldHead, nb, nh, nd); c != "" {
		skip("checkout_changed", c)
		return nil
	}
	if _, ge, err = d.ckGit("-c", "core.hooksPath=/dev/null", "merge", "--ff-only", ref); err != nil {
		skip("merge_failed", ge.detail())
		return nil
	}
	d.logGlobal("checkout_synced", map[string]any{"branch": branch, "old_head": short(oldHead), "new_head": short(newHead), "released": released})
	d.checkoutHook(ctx, branch, newHead, released, failed)
	return nil
}

// checkoutHook runs the post-merge hook the way git would have (git's hooks were off for the
// fast-forward): <git-common-dir>/hooks/post-merge, when it exists and is executable, from the
// repo root with argument 0. core.hooksPath is never honored: a worker can set it. The hook runs
// only when its sha256 equals the one a human pinned with `efk git pin`; a changed or unpinned
// hook is logged (checkout_hook, reason HOOK_CHANGED) and skipped. The fast-forward stands
// whatever happens. Right before it runs, the branch, HEAD (still newHead) and tracked
// cleanliness are re-checked, and then the hook is hashed.
func (d *daemon) checkoutHook(ctx context.Context, branch, newHead string, released []string, failed func(*gitErr)) {
	out, ge, err := d.ckGit("rev-parse", "--git-common-dir")
	if err != nil {
		failed(ge)
		return
	}
	common := strings.TrimSpace(out)
	if !filepath.IsAbs(common) { // git prints it relative to the checkout it ran in
		common = filepath.Join(repoRoot(d.e.dir), common)
	}
	hook := postMergeHook(common)
	if !hookRunnable(hook) {
		return
	}
	if checkoutBeforeHook != nil {
		checkoutBeforeHook()
	}
	nb, nh, nd, ge := d.ckState()
	if ge != nil {
		failed(ge)
		return
	}
	if c := changed(branch, newHead, nb, nh, nd); c != "" {
		d.logGlobal("checkout_hook", map[string]any{"hook": hook, "reason": "checkout_changed", "detail": c, "output": ""})
		return
	}
	pinned, ok := d.pinnedHook(ctx)
	got, herr := hookDigest(hook)
	if !ok || herr != nil || got == "" || got != pinned {
		detail := "post-merge hook is not the pinned one; review it, then run `efk git pin`"
		if pinned == "" {
			detail = "post-merge hook is not pinned; review it, then run `efk git pin`"
		}
		d.logGlobal("checkout_hook", map[string]any{"hook": hook, "reason": "HOOK_CHANGED", "detail": detail, "output": ""})
		return
	}
	d.logGlobal("checkout_hook", runHook(ctx, hook, repoRoot(d.e.dir)))
}

// pinnedHook is the post-merge hook sha256 the board holds ("" = none pinned); ok is false when the
// board cannot be read (fail closed).
func (d *daemon) pinnedHook(ctx context.Context) (string, bool) {
	b, err := checkoutBoard(ctx, d)
	if err != nil {
		return "", false
	}
	return b.PostMergeHookSHA256, true
}

// runHook runs hook with argument 0 in dir, in its own process group, for at most
// checkoutHookTimeout; a cancelled ctx kills it at once. It returns the checkout_hook fields.
func runHook(ctx context.Context, hook, dir string) map[string]any {
	tail := &tailBuf{}
	cmd := exec.Command(hook, "0")
	cmd.Dir = dir // the factory checkout, whatever the daemon's own working directory is
	cmd.Stdout, cmd.Stderr = tail, tail
	cmd.WaitDelay = 2 * time.Second
	setHookGroup(cmd)
	f := map[string]any{"hook": hook}
	if err := cmd.Start(); err != nil {
		f["reason"], f["detail"], f["output"] = "start_failed", err.Error(), ""
		return f
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	timer := time.NewTimer(checkoutHookTimeout)
	defer timer.Stop()
	select {
	case err := <-done:
		code := 0
		var ee *exec.ExitError
		switch {
		case err == nil, errors.Is(err, exec.ErrWaitDelay):
		case errors.As(err, &ee):
			code = ee.ExitCode()
		default:
			code = -1
		}
		f["exit_code"] = code
	case <-timer.C:
		killHook(cmd)
		<-done
		f["reason"] = "timeout"
	case <-ctx.Done():
		killHook(cmd)
		<-done
		f["reason"] = "cancelled"
	}
	f["output"] = tail.String()
	return f
}

// tailBuf keeps the last hookTailBytes bytes written to it; String returns the last
// hookTailLines lines of them (a last line without a newline counts as a line).
type tailBuf struct{ b []byte }

func (t *tailBuf) Write(p []byte) (int, error) {
	t.b = append(t.b, p...)
	if len(t.b) > 2*hookTailBytes {
		t.b = append([]byte(nil), t.b[len(t.b)-hookTailBytes:]...)
	}
	return len(p), nil
}

func (t *tailBuf) String() string {
	b := t.b
	if len(b) > hookTailBytes {
		b = b[len(b)-hookTailBytes:]
	}
	s := strings.TrimRight(strings.ToValidUTF8(string(b), ""), "\r\n")
	lines := strings.Split(s, "\n")
	if len(lines) > hookTailLines {
		lines = lines[len(lines)-hookTailLines:]
	}
	return strings.Join(lines, "\n")
}

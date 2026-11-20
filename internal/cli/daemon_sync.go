package cli

import (
	"bytes"
	"context"
	"fmt"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// retryBase is the base branch a retried task syncs with: the PR base rule (applied
// sdlc.base_branches[0]) or, for a dependent, the base its dependencies merged into. Never
// origin/HEAD. A task that can never sync is moved to blocked_human before returning.
func (d *daemon) retryBase(t *board.Task) (string, error) {
	_, applied, _, err := d.e.load(context.Background())
	if err != nil || applied == nil {
		return "", efkerr.New("CONFIG_NOT_APPLIED", "no applied config")
	}
	if len(applied.SDLC.Repos) == 0 {
		return "", blockQueued(d.e, t.TaskID, "REPO_NOT_ALLOWED", "applied sdlc.repos is empty; set it in efk.yaml and `efk apply`, then efk unblock "+t.TaskID)
	}
	bases := applied.SDLC.BaseBranches
	if len(bases) == 0 {
		return "", blockQueued(d.e, t.TaskID, "BASE_NOT_ALLOWED", "sdlc.base_branches is empty; set it in efk.yaml and `efk apply`, then efk unblock "+t.TaskID)
	}
	if len(t.DependsOn) == 0 {
		return bases[0], nil
	}
	base, err := d.dependentBase(t)
	if err != nil {
		return "", err
	}
	for _, b := range bases {
		if b == base {
			return base, nil
		}
	}
	return "", blockQueued(d.e, t.TaskID, "BASE_NOT_ALLOWED", fmt.Sprintf("base branch %q is not in applied sdlc.base_branches; add it and `efk apply`, then efk unblock %s", base, t.TaskID))
}

func short(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}

// syncRetryBase merges the latest origin/<base> into a reused (retry) worktree's branch. It only
// ever fast-forwards or merges: no rebase, no hard reset, no force-push. A conflict or dirty tree
// is logged and the worker still runs; an unverifiable abort fails the run.
func (d *daemon) syncRetryBase(t *board.Task, ws string) error {
	base, err := d.retryBase(t)
	if err != nil {
		return err
	}
	g := func(args ...string) ([]byte, error) {
		return gitRun("git", append([]string{"-C", ws}, args...)...)
	}
	out, err := g("status", "--porcelain")
	if err != nil {
		return efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("git status in %s: %v: %s", ws, err, bytes.TrimSpace(out)))
	}
	if len(bytes.TrimSpace(out)) > 0 {
		d.log("base_sync_skipped", t.TaskID, nil, map[string]any{"base": base, "reason": "dirty"})
		return nil
	}
	if err := d.syncTaskBranch(t, ws); err != nil {
		return err
	}
	if b, err := gitRun("git", "-C", ws, "fetch", "origin", base); err != nil {
		return efkerr.New("FETCH_FAILED", fmt.Sprintf("git fetch origin %s: %v: %s", base, err, bytes.TrimSpace(b)))
	}
	ref := "origin/" + base
	if _, err := g("merge-base", "--is-ancestor", ref, "HEAD"); err == nil {
		return nil
	}
	old, err := g("rev-parse", "HEAD")
	if err != nil {
		return efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("git rev-parse HEAD in %s: %v", ws, err))
	}
	oldHead := strings.TrimSpace(string(old))
	mout, merr := g("merge", "--ff", "--no-edit", ref)
	if merr == nil {
		nh, _ := g("rev-parse", "HEAD")
		newHead := strings.TrimSpace(string(nh))
		d.log("base_synced", t.TaskID, nil, map[string]any{"base": base, "old_head": short(oldHead), "new_head": short(newHead)})
		return nil
	}
	first, _, _ := strings.Cut(strings.TrimSpace(string(mout)), "\n")
	paths := []string{}
	if u, err := g("diff", "--name-only", "--diff-filter=U"); err == nil {
		for _, p := range strings.Split(strings.TrimSpace(string(u)), "\n") {
			if p != "" {
				paths = append(paths, p)
			}
		}
	}
	abortOK := true
	if _, err := g("rev-parse", "-q", "--verify", "MERGE_HEAD"); err == nil {
		if _, err := g("merge", "--abort"); err != nil {
			abortOK = false
		}
	}
	if abortOK {
		h, herr := g("rev-parse", "HEAD")
		st, serr := g("status", "--porcelain")
		abortOK = herr == nil && serr == nil && strings.TrimSpace(string(h)) == oldHead && len(bytes.TrimSpace(st)) == 0
	}
	if !abortOK {
		return efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("base merge failed and the worktree %s could not be restored; fix it by hand", ws))
	}
	d.log("base_sync_conflict", t.TaskID, nil, map[string]any{"base": base, "paths": paths, "stderr": first})
	return nil
}

// syncTaskBranch merges commits pushed to the task's own branch on origin (efk/<task>, e.g. a
// human's conflict fix on the PR) into the reused worktree, so a retry never releases a local
// branch that is behind its PR. No remote branch yet is a no-op. Merge only: no reset, no force.
// A conflict is aborted and logged; the release push then fails loudly instead of losing work.
func (d *daemon) syncTaskBranch(t *board.Task, ws string) error {
	branch := "efk/" + t.TaskID
	g := func(args ...string) ([]byte, error) {
		return gitRun("git", append([]string{"-C", ws}, args...)...)
	}
	if out, err := g("ls-remote", "--heads", "origin", "refs/heads/"+branch); err != nil {
		return efkerr.New("FETCH_FAILED", fmt.Sprintf("git ls-remote origin %s: %v: %s", branch, err, bytes.TrimSpace(out)))
	} else if len(bytes.TrimSpace(out)) == 0 {
		return nil
	}
	remote := "refs/remotes/origin/" + branch
	if b, err := g("fetch", "origin", "+refs/heads/"+branch+":"+remote); err != nil {
		return efkerr.New("FETCH_FAILED", fmt.Sprintf("git fetch origin %s: %v: %s", branch, err, bytes.TrimSpace(b)))
	}
	if _, err := g("merge-base", "--is-ancestor", remote, "HEAD"); err == nil {
		return nil
	}
	old, err := g("rev-parse", "HEAD")
	if err != nil {
		return efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("git rev-parse HEAD in %s: %v", ws, err))
	}
	oldHead := strings.TrimSpace(string(old))
	if mout, merr := g("merge", "--ff", "--no-edit", remote); merr != nil {
		first, _, _ := strings.Cut(strings.TrimSpace(string(mout)), "\n")
		if _, err := g("rev-parse", "-q", "--verify", "MERGE_HEAD"); err == nil {
			_, _ = g("merge", "--abort")
		}
		h, herr := g("rev-parse", "HEAD")
		st, serr := g("status", "--porcelain")
		if herr != nil || serr != nil || strings.TrimSpace(string(h)) != oldHead || len(bytes.TrimSpace(st)) > 0 {
			return efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("task branch merge failed and the worktree %s could not be restored; fix it by hand", ws))
		}
		d.log("branch_sync_conflict", t.TaskID, nil, map[string]any{"branch": branch, "stderr": first})
		return nil
	}
	nh, _ := g("rev-parse", "HEAD")
	d.log("branch_synced", t.TaskID, nil, map[string]any{"branch": branch, "old_head": short(oldHead), "new_head": short(strings.TrimSpace(string(nh)))})
	return nil
}

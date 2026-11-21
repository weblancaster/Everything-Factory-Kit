package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// baseConflict fetches origin/<base> into ws and reports whether merging it into HEAD would
// conflict, with the conflicted paths. origin/<base> already an ancestor of HEAD, or a lag that
// merges cleanly, is not a conflict; neither is a workspace with no origin remote or an origin
// without <base>. Git state is the only source of truth: nothing is written
// to the worktree (git merge-tree --write-tree only writes objects). Any other failed fetch
// is FETCH_FAILED so callers can fail closed.
func baseConflict(ctx context.Context, ws, base string) (paths []string, conflicted bool, err error) {
	g := func(args ...string) ([]byte, error) {
		var stderr bytes.Buffer
		c := exec.CommandContext(ctx, "git", append([]string{"-C", ws}, args...)...)
		c.Stderr = &stderr
		out, err := c.Output()
		if err != nil && stderr.Len() > 0 {
			err = fmt.Errorf("%w: %s", err, bytes.TrimSpace(stderr.Bytes()))
		}
		return out, err
	}
	// Nothing to compare against is not a conflict: no origin remote at all (a local-only
	// factory), or origin provably has no <base> branch (ls-remote --exit-code exits 2).
	if _, err := g("remote", "get-url", "origin"); err != nil {
		return nil, false, nil
	}
	var lre *exec.ExitError
	if _, err := g("ls-remote", "--exit-code", "--heads", "origin", "refs/heads/"+base); errors.As(err, &lre) && lre.ExitCode() == 2 {
		return nil, false, nil
	}
	if _, err := g("fetch", "-q", "origin", base); err != nil {
		return nil, false, efkerr.New("FETCH_FAILED", fmt.Sprintf("git fetch origin %s in %s: %v", base, ws, err))
	}
	ref := "origin/" + base
	if _, err := g("merge-base", "--is-ancestor", ref, "HEAD"); err == nil {
		return nil, false, nil
	}
	out, err := g("merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", ref)
	var ee *exec.ExitError
	switch {
	case err == nil:
		return nil, false, nil
	case errors.As(err, &ee) && ee.ExitCode() == 1:
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		for _, p := range lines[1:] { // line 1 is the tree OID
			if p = strings.TrimSpace(p); p != "" && !containsStr(paths, p) {
				paths = append(paths, p)
			}
		}
		return paths, true, nil
	default:
		return nil, false, efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("git merge-tree HEAD %s in %s: %v", ref, ws, err))
	}
}

func containsStr(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}

// taskBaseBranch is the base a PRODUCE task syncs with and opens its PR against, via the
// existing evidenceBase rule (openPR's choice, same as daemon.retryBase): "" when it cannot be
// resolved (no sdlc repos/bases, unknown dependency base), so the check is skipped and the
// daemon's own base handling reports the problem.
func taskBaseBranch(b board.Board, cfg *config.Config, t *board.Task) string {
	if cfg == nil {
		return ""
	}
	base, err := evidenceBase(b, t, cfg)
	if err != nil {
		return ""
	}
	return base
}

// baseConflictSection is the capsule preamble telling a retried worker its branch conflicts
// with origin/<base> and must be merged (never rebased) before anything else.
func baseConflictSection(base, sha string, paths []string) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "## Base conflict (resolve first)\n\n")
	fmt.Fprintf(&sb, "This branch conflicts with origin/%s (%s). Its PR cannot merge until you resolve it. Conflicted paths:\n\n", base, sha)
	for _, p := range paths {
		fmt.Fprintf(&sb, "- %s\n", p)
	}
	fmt.Fprintf(&sb, "\nFirst: `git merge origin/%s`, resolve every conflict keeping both sides' intent, run the gates, and commit the merge. Never rebase or force-push. Verify refuses a HEAD that still conflicts (BASE_CONFLICT_UNRESOLVED).\n\n", base)
	return sb.String()
}

// parkedConflictSHAs returns the verified SHAs that release already parked as PR_CONFLICT for
// t's lineage: a lineage task's last verified_pass SHA before its blocked_human{PR_CONFLICT}.
func (e *cfgEnv) parkedConflictSHAs(ctx context.Context, b board.Board, t *board.Task) map[string]bool {
	ids := lineageIDs(b, t)
	last := map[string]string{}
	out := map[string]bool{}
	_ = eventlog.ReadFrom(ctx, filepath.Join(filepath.Clean(e.dir), "events.jsonl"), 0, "", 0, func(ev eventlog.Event, _ int64) error {
		var d eventlog.RunData
		if (ev.Type != "verified_pass" && ev.Type != "blocked_human") || json.Unmarshal(ev.Data, &d) != nil || !ids[d.TaskID] {
			return nil
		}
		if ev.Type == "verified_pass" && d.VerifiedSHA != "" {
			last[d.TaskID] = d.VerifiedSHA
		} else if ev.Type == "blocked_human" && d.ErrorCode == "PR_CONFLICT" && last[d.TaskID] != "" {
			out[last[d.TaskID]] = true
		}
		return nil
	})
	return out
}

// lineageIDs is t plus every task sharing its lineage id (a cancel-and-re-ask keeps the lineage).
func lineageIDs(b board.Board, t *board.Task) map[string]bool {
	lin := t.LineageID
	if lin == "" {
		lin = t.TaskID
	}
	ids := map[string]bool{t.TaskID: true}
	for id, x := range b.Tasks {
		if x.LineageID == lin || id == lin {
			ids[id] = true
		}
	}
	return ids
}

package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// MergeKind is the effect `efk release` proposes (registered by the sdlc pack).
const MergeKind = "git.merge_pr"

// envSecrets reads executor secrets from EFK's own environment (never a worker's).
type envSecrets struct{}

func (envSecrets) Get(n string) (string, error) {
	if v := os.Getenv(n); v != "" {
		return v, nil
	}
	return "", fmt.Errorf("%s not set", n)
}

// Release implements `efk release <task> [--confirm T [--quote Q]]`: propose git.merge_pr for a
// verified_pass task from the PR its worker recorded in result.json, bound to the verified
// artifacts_sha256; a yes when the tier needs one; then execute through the effect pipeline.
// effect_executed moves the task to released (reducer).
func Release(reg *effect.Registry, checks ...policy.Check) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("release", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		confirm, quote := approvalFlags(fs)
		usage := efkerr.New("USAGE", "efk release <task_id> [--confirm <token> [--quote \"<words>\"]] [--dir D]")
		if len(args) == 0 || strings.HasPrefix(args[0], "-") {
			return usage
		}
		id := args[0]
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
			return usage
		}
		if isWorker() {
			return efkerr.New("WORKER_FORBIDDEN", "efk release is not available to workers (merge runs under EFK's own gh login)")
		}
		if _, ok := reg.Get(MergeKind); !ok {
			return efkerr.New("EFFECT_UNKNOWN", MergeKind+" is not registered (sdlc pack)")
		}
		ctx := context.Background()
		file, applied, _, err := e.load(ctx)
		if err != nil {
			return err
		}
		if applied.Folder() {
			return efkerr.New("FOLDER_MODE_APPROVE", fmt.Sprintf("task %s: a folder factory pushes, opens and merges nothing; its verified output stays in its run folder for your approval (efk pending: %s%s)", id, outputPrefix, id))
		}
		eff, _, err := config.Effective(file, applied, nil)
		if err != nil {
			return err
		}
		reg.Blobs, reg.LockDir, reg.Env.Secrets = e.blobs(), filepath.Join(filepath.Clean(e.dir), "locks"), envSecrets{}
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		m := store.Meta{Actor: actor(ctx, s)}
		// Settle any merge left in flight by a crashed release before deciding anything.
		before, err := s.Board(ctx)
		if err != nil {
			return err
		}
		if err := effect.Recover(ctx, s, reg, m); err != nil {
			return err
		}
		b, err := s.Board(ctx)
		if err != nil {
			return err
		}
		installGitPin(b)
		t := b.Tasks[id]
		if t != nil && t.Status == board.StatusReleased && before.Tasks[id] != nil && before.Tasks[id].Status == board.StatusVerifiedPass {
			for eid, ef := range b.Effects {
				if ef.TaskID == id && ef.Kind == MergeKind && ef.Status == board.EffectExecuted {
					return writeJSON(out, map[string]any{"task_id": id, "effect_id": eid, "status": ef.Status, "task_status": t.Status, "reconciled": true})
				}
			}
		}
		if t == nil {
			return efkerr.New("TASK_NOT_FOUND", "no task "+id)
		}
		if t.Status != board.StatusVerifiedPass {
			return efkerr.New("ILLEGAL_TRANSITION", fmt.Sprintf("task %s is %s; release needs verified_pass", id, t.Status))
		}
		// A failed merge (e.g. reconciled as never executed), or one denied because its floor now
		// needs a human yes after an agent self-approved it, gets a fresh effect id on retry.
		effectID := releaseEffectID(b, "merge", t)
		pol := policyFor(eff, checks...)
		factsNow := func(ctx context.Context, nb board.Board) (policy.Facts, error) {
			return policy.Facts{Board: nb, Now: time.Now()}, nil
		}
		if b.Effects[effectID] == nil {
			// Never today's result.json: the bytes recorded at submit, by their hash.
			r, err := SubmittedResult(e.blobs(), t.ArtifactsSHA256)
			if err != nil {
				return err
			}
			if (r.PR == nil || r.PR.Number == 0) && r.Branch == "" && t.Workspace != "" {
				// Daemon worktrees sit on efk/<task>: that branch is the worker's.
				if br := gitOutIn(t.Workspace, "symbolic-ref", "--short", "HEAD"); strings.HasPrefix(br, "efk/") {
					r.Branch = br
				}
			}
			if (r.PR == nil || r.PR.Number == 0) && r.Branch != "" {
				// The worker only committed: EFK pushes its branch and opens the PR (gh.pr_create).
				pr, err := e.openPR(ctx, s, reg, pol, factsNow, m, t, r, eff)
				if err != nil {
					return err
				}
				r.PR = pr
			}
			if r.PR == nil || r.PR.Number == 0 || r.PR.Repo == "" {
				return efkerr.New("RESULT_NO_PR", "result.json of run "+t.RunID+" names no branch and no pr {repo, number}")
			}
			if t.VerifiedSHA == "" {
				return efkerr.New("HEAD_MOVED", "task "+id+" has no verified_sha; re-verify it")
			}
			if !slices.Contains(eff.SDLC.Repos, r.PR.Repo) {
				return efkerr.New("REPO_NOT_ALLOWED", r.PR.Repo+" is not in the applied sdlc.repos")
			}
			base, err := e.prBase(ctx, reg, r.PR.Repo, r.PR.Number)
			if err != nil {
				return err
			}
			if !slices.Contains(eff.SDLC.BaseBranches, base) {
				return efkerr.New("BASE_NOT_ALLOWED", fmt.Sprintf("%s#%d targets %s; applied sdlc.base_branches: %s", r.PR.Repo, r.PR.Number, base, strings.Join(eff.SDLC.BaseBranches, ", ")))
			}
			pm := map[string]any{"repo": r.PR.Repo, "pr": r.PR.Number, "head_sha": t.VerifiedSHA, "artifacts_sha256": t.ArtifactsSHA256, "base": base}
			if len(eff.SDLC.CheckFallbacks) > 0 {
				pm["check_fallbacks"] = eff.SDLC.CheckFallbacks
			}
			params, _ := json.Marshal(pm)
			v, err := effect.Propose(ctx, s, reg, pol, factsNow, m, policy.Proposal{EffectID: effectID, Kind: MergeKind, Params: params, Task: board.Task{TaskID: id}, Base: base})
			if err != nil {
				return err
			}
			if !v.Allow {
				return efkerr.New("POLICY_DENIED", effectID+": "+strings.Join(v.Reasons, "; "))
			}
		}
		// Pending CI is a wait, not a failed merge: keep the proposed effect (reused next time),
		// execute nothing, record no effect_failed.
		// A PR that cannot merge parks the task for the human first (a conflict must not hide
		// behind pending CI); an unknown mergeability is a wait too.
		pr, repo, info, fallbacks, err := e.prState(ctx, s, reg, effectID)
		if err != nil {
			return err
		}
		if info != nil {
			if code, why := parkReason(*info, pr); code != "" {
				if code == "PR_CONFLICT" {
					code, why = e.classifyConflict(ctx, s, reg, effectID, t, *info, pr, why)
				}
				msg := fmt.Sprintf("%s: %s", effectID, why)
				perr := s.Mutate(ctx, m, func(tx *store.Tx) error {
					_, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: t.RunID}, ErrorCode: code, Message: msg})
					return err
				})
				if perr != nil {
					return perr
				}
				return efkerr.New(code, msg)
			}
			// An eligible reviewer's open change request comes before pending checks and the merge.
			if err := e.reviewGate(ctx, s, m, t, repo, pr, effectID, applied.Retries.MaxAttempts); err != nil {
				return err
			}
			if info.Mergeable == "UNKNOWN" {
				return efkerr.New("CHECKS_PENDING", fmt.Sprintf("%s: PR #%d mergeability is still being computed", effectID, pr))
			}
			if pend := info.PendingWith(fallbacks); len(pend) > 0 {
				return efkerr.New("CHECKS_PENDING", fmt.Sprintf("%s: checks still running or waiting for their configured fallback check to appear: %s", effectID, strings.Join(pend, ", ")))
			}
		}
		if *confirm != "" {
			a := []string{"effect:" + effectID, "--dir", e.dir, "--confirm", *confirm}
			if *quote != "" {
				a = append(a, "--quote", *quote)
			}
			if err := Approve(reg)(a, io.Discard, errw); err != nil {
				return err
			}
		}
		if err := effect.Execute(ctx, s, reg, pol, factsNow, m, effectID); err != nil {
			return err
		}
		nb, err := s.Board(ctx)
		if err != nil {
			return err
		}
		ef := nb.Effects[effectID]
		return writeJSON(out, map[string]any{"task_id": id, "effect_id": effectID, "status": ef.Status, "task_status": nb.Tasks[id].Status})
	}
}

// openPR pushes the worker's verified branch and opens its PR through the gh.pr_create effect
// (no task binding, so its execution does not release the task). Idempotent per attempt: a PR
// already opened for this attempt is reused.
func (e *cfgEnv) openPR(ctx context.Context, s store.Store, reg *effect.Registry, pol *policy.Engine, facts effect.FactsFn,
	m store.Meta, t *board.Task, r Result, eff *config.Config) (*PRRef, error) {
	if len(eff.SDLC.Repos) == 0 || len(eff.SDLC.BaseBranches) == 0 {
		return nil, efkerr.New("REPO_NOT_ALLOWED", "applied sdlc.repos / sdlc.base_branches are empty; set them in efk.yaml and `efk apply`")
	}
	repo, base := eff.SDLC.Repos[0], eff.SDLC.BaseBranches[0]
	b, err := s.Board(ctx)
	if err != nil {
		return nil, err
	}
	id := releaseEffectID(b, "pr", t)
	if b.Effects[id] == nil {
		if len(t.DependsOn) > 0 {
			// A dependent's PR targets the base its worktree was built from, which must still be applied.
			dbase, derr := dependencyBase(b, t, eff.SDLC.BaseBranches)
			code, msg := "", ""
			if derr != nil {
				var ee *efkerr.Error
				if !errors.As(derr, &ee) {
					return nil, derr
				}
				code, msg = ee.Code, ee.Message
			} else if !slices.Contains(eff.SDLC.BaseBranches, dbase) {
				code = "BASE_NOT_ALLOWED"
				msg = fmt.Sprintf("%s: base %s (where its dependencies merged) is not in the applied sdlc.base_branches: %s", t.TaskID, dbase, strings.Join(eff.SDLC.BaseBranches, ", "))
			}
			if code != "" {
				perr := s.Mutate(ctx, m, func(tx *store.Tx) error {
					_, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: t.TaskID, RunID: t.RunID}, ErrorCode: code, Message: msg})
					return err
				})
				if perr != nil {
					return nil, perr
				}
				return nil, efkerr.New(code, msg)
			}
			base = dbase
		}
		ws := t.Workspace
		if ws == "" {
			ws, _ = filepath.Abs(".")
		}
		title := prTitle(r.Title, firstCommitSubject(ws, base, r.Branch), t.TaskID)
		why := firstParagraph(taskDescription(b, e.blobs(), t))
		if why == "" { // plan tasks have no separate title: the task id names it
			why = t.TaskID
		}
		gates, err := verifiedRecord(ctx, s, t)
		if err != nil {
			return nil, err
		}
		body := prBody(prBodyInput{Summary: r.Summary, Why: why, TaskID: t.TaskID, SHA: t.VerifiedSHA,
			Gates: gates, NotTested: r.NotTested, Risks: r.Risks})
		params, _ := json.Marshal(sdlc.PRCreateParams{Repo: repo, Head: r.Branch, Base: base, Title: title,
			Body: body, Workspace: ws, HeadSHA: t.VerifiedSHA})
		v, err := effect.Propose(ctx, s, reg, pol, facts, m, policy.Proposal{EffectID: id, Kind: sdlc.PRCreateKind, Params: params})
		if err != nil {
			return nil, err
		}
		if !v.Allow {
			return nil, efkerr.New("POLICY_DENIED", id+": "+strings.Join(v.Reasons, "; "))
		}
	}
	if b.Effects[id] == nil || b.Effects[id].Status != board.EffectExecuted {
		// gh.pr_create pushes with the repo's git config: a worker-planted core.sshCommand, remote
		// rewrite or credential helper must not run. Unpinned (legacy) factories are not blocked.
		if pin := b.GitConfigSHA256; pin != "" {
			dir := t.Workspace
			if dir == "" {
				dir = "."
			}
			if err := checkGitPin(ctx, "", pin, "-C", dir); err != nil {
				return nil, err
			}
		}
		if err := effect.Execute(ctx, s, reg, pol, facts, m, id); err != nil {
			return nil, err
		}
	}
	var o struct {
		Number int `json:"number"`
	}
	if err := eventlog.ReadFrom(ctx, filepath.Join(filepath.Clean(e.dir), "events.jsonl"), 0, "", 0, func(ev eventlog.Event, _ int64) error {
		var d eventlog.EffectData
		if ev.Type == "effect_executed" && json.Unmarshal(ev.Data, &d) == nil && d.EffectID == id {
			_ = json.Unmarshal(d.Outcome, &o)
		}
		return nil
	}); err != nil {
		return nil, err
	}
	if o.Number == 0 {
		return nil, efkerr.New("EFFECT_FAILED", id+": gh.pr_create returned no PR number")
	}
	return &PRRef{Repo: repo, Number: o.Number, HeadSHA: t.VerifiedSHA}, nil
}

// verifiedRecord is the verified_pass event that verified t's current run at t.VerifiedSHA
// (the last one), or nil when the log holds none. It reads the log through the store, as
// readTask (taskread.go) does.
func verifiedRecord(ctx context.Context, s store.Store, t *board.Task) (*eventlog.RunData, error) {
	var found *eventlog.RunData
	err := s.Tail(ctx, 0, func(ev eventlog.Event) error {
		var d eventlog.RunData
		if ev.Type == "verified_pass" && json.Unmarshal(ev.Data, &d) == nil && d.TaskID == t.TaskID && d.RunID == t.RunID && d.VerifiedSHA == t.VerifiedSHA {
			found = &d
		}
		return nil
	})
	return found, err
}

// releaseEffectID is the id release uses for task t's effect of the given prefix ("merge" for
// git.merge_pr, "pr" for gh.pr_create): <prefix>-<task>-a<attempt>, then -r2, -r3… past every
// effect retryPast skips. The daemon reads the same ids to see what release would act on.
func releaseEffectID(b board.Board, prefix string, t *board.Task) string {
	id := fmt.Sprintf("%s-%s-a%d", prefix, t.TaskID, t.Attempt)
	for n := 2; retryPast(b.Effects[id]); n++ {
		id = fmt.Sprintf("%s-%s-a%d-r%d", prefix, t.TaskID, t.Attempt, n)
	}
	return id
}

// retryPast: release proposes a fresh effect instead of ef when ef failed (e.g. reconciled as
// never executed) or was denied because an agent's self-approval cannot satisfy a floor that
// needs a human yes (effect.HumanApprovalReason); the fresh effect then waits for the human.
func retryPast(ef *board.Effect) bool {
	if ef == nil {
		return false
	}
	return ef.Status == board.EffectFailed ||
		ef.Status == board.EffectDenied && slices.Contains(ef.Reasons, effect.HumanApprovalReason(ef.Kind))
}

// prBase reads the PR's current base branch under EFK's ambient gh login (read-only gh pr view).
func (e *cfgEnv) prBase(ctx context.Context, reg *effect.Registry, repo string, pr int) (string, error) {
	if err := sdlc.AuthCheck(ctx); err != nil {
		return "", err
	}
	i, err := sdlc.View(ctx, repo, pr)
	if err != nil {
		return "", err
	}
	return i.Base, nil
}

// AppliedExitCodes returns the applied `release.exit_codes` under dir (nil if none/unreadable),
// so the merge executor maps gh exit codes from the human-applied baseline, never the file.
func AppliedExitCodes(dir string) func() map[string]string {
	return func() map[string]string {
		e := &cfgEnv{dir: dir}
		ctx := context.Background()
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		if applied, _, err := config.Applied(ctx, s, e.blobs()); err == nil && applied != nil {
			return applied.Release.ExitCodes
		}
		return nil
	}
}

// parkReason says why a PR can no longer be merged by release (code "" when it can still try):
// closed or merged outside EFK first, then a conflict.
func parkReason(i sdlc.PRInfo, pr int) (code, why string) {
	switch {
	case i.State == "CLOSED":
		return "PR_CLOSED", fmt.Sprintf("PR #%d is closed; reopen it and efk unblock, or efk cancel", pr)
	case i.State == "MERGED":
		return "PR_MERGED_OUTSIDE", fmt.Sprintf("PR #%d was merged outside EFK; efk cancel the task", pr)
	case i.Mergeable == "CONFLICTING":
		return "PR_CONFLICT", fmt.Sprintf("PR #%d conflicts with its base; rebase/redo the branch or efk cancel", pr)
	}
	return "", ""
}

// classifyConflict refines a PR_CONFLICT park: PR_SUPERSEDED when the change is provably already
// on the base (fail-closed, see superseded), else PR_CONFLICT, noting repeated redo cycles.
func (e *cfgEnv) classifyConflict(ctx context.Context, s store.Store, reg *effect.Registry, effectID string, t *board.Task, info sdlc.PRInfo, pr int, why string) (string, string) {
	b, err := s.Board(ctx)
	if err == nil {
		if ef := b.Effects[effectID]; ef != nil {
			if raw, gerr := reg.Blobs.Get(ef.ParamsSHA256); gerr == nil {
				var p sdlc.MergeParams
				if json.Unmarshal(raw, &p) == nil && p.Repo != "" && p.PR == pr {
					ws, _ := filepath.Abs(".")
					if superseded(ctx, supersedeInput{Dir: ws, Repo: p.Repo, Base: info.Base, BoundBase: p.Base,
						VerifiedSHA: t.VerifiedSHA, HeadRefOid: info.HeadRefOid}) {
						return "PR_SUPERSEDED", fmt.Sprintf("PR #%d: the change is already on %s; efk cancel %s and close the PR", pr, p.Base, t.TaskID)
					}
				}
			}
		}
	}
	if n := e.conflictParks(ctx, b, t); n >= 2 {
		why += fmt.Sprintf("; redone %d times; consider efk cancel", n)
	}
	return "PR_CONFLICT", why
}

// conflictParks counts earlier PR_CONFLICT parks of t's lineage (tasks sharing its lineage id).
func (e *cfgEnv) conflictParks(ctx context.Context, b board.Board, t *board.Task) int {
	ids := lineageIDs(b, t)
	n := 0
	_ = eventlog.ReadFrom(ctx, filepath.Join(filepath.Clean(e.dir), "events.jsonl"), 0, "", 0, func(ev eventlog.Event, _ int64) error {
		var d eventlog.RunData
		if ev.Type == "blocked_human" && json.Unmarshal(ev.Data, &d) == nil && d.ErrorCode == "PR_CONFLICT" && ids[d.TaskID] {
			n++
		}
		return nil
	})
	return n
}

// prState reads the PR bound to the merge effect (read-only gh pr view). info is nil when the
// effect is gone or already executed, so there is nothing to check.
func (e *cfgEnv) prState(ctx context.Context, s store.Store, reg *effect.Registry, effectID string) (int, string, *sdlc.PRInfo, map[string]string, error) {
	b, err := s.Board(ctx)
	if err != nil {
		return 0, "", nil, nil, err
	}
	ef := b.Effects[effectID]
	if ef == nil || ef.Status == board.EffectExecuted {
		return 0, "", nil, nil, nil
	}
	raw, err := reg.Blobs.Get(ef.ParamsSHA256)
	if err != nil {
		return 0, "", nil, nil, err
	}
	var p sdlc.MergeParams
	if err := json.Unmarshal(raw, &p); err != nil || p.Repo == "" {
		return 0, "", nil, nil, nil
	}
	if err := sdlc.AuthCheck(ctx); err != nil {
		return 0, "", nil, nil, err
	}
	i, err := sdlc.View(ctx, p.Repo, p.PR)
	if err != nil {
		return 0, "", nil, nil, err
	}
	return p.PR, p.Repo, &i, p.CheckFallbacks, nil
}

var conventionalTitle = regexp.MustCompile(`^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^()\s][^()]*\))?!?: \S.*$`)

const maxTitleLen = 72

func validTitle(s string) bool {
	return len(s) <= maxTitleLen && !strings.ContainsAny(s, "\r\n") && conventionalTitle.MatchString(s)
}

// prTitle picks the PR title: the worker's title, else the first commit's subject, else
// "chore: <task id>"; only a valid Conventional Commits title of at most 72 characters is used.
func prTitle(resultTitle, commitSubject, taskID string) string {
	for _, c := range []string{strings.TrimSpace(resultTitle), strings.TrimSpace(commitSubject)} {
		if validTitle(c) {
			return c
		}
	}
	t := "chore: " + taskID
	if len(t) > maxTitleLen {
		t = t[:maxTitleLen]
	}
	return t
}

// firstParagraph is the text up to the first blank line, trimmed.
func firstParagraph(s string) string {
	s = strings.ReplaceAll(strings.TrimSpace(s), "\r\n", "\n")
	if i := strings.Index(s, "\n\n"); i >= 0 {
		s = s[:i]
	}
	return strings.TrimSpace(s)
}

// firstCommitSubject is the subject of the oldest commit on branch since base ("" if none).
func firstCommitSubject(ws, base, branch string) string {
	for _, b := range []string{"origin/" + base, base} {
		if out := gitOutIn(ws, "log", "--reverse", "--format=%s", b+".."+branch); out != "" {
			l, _, _ := strings.Cut(out, "\n")
			return strings.TrimSpace(l)
		}
	}
	return ""
}

package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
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
		if os.Getenv("EFK_WORKER_TOKEN") != "" {
			return efkerr.New("WORKER_FORBIDDEN", "efk release is not available to workers (merge runs with EFK's token)")
		}
		if _, ok := reg.Get(MergeKind); !ok {
			return efkerr.New("EFFECT_UNKNOWN", MergeKind+" is not registered (sdlc pack)")
		}
		ctx := context.Background()
		file, applied, _, err := e.load(ctx)
		if err != nil {
			return err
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
		// A failed merge (e.g. reconciled as never executed) gets a fresh effect id on retry.
		effectID := fmt.Sprintf("merge-%s-a%d", id, t.Attempt)
		for n := 2; b.Effects[effectID] != nil && b.Effects[effectID].Status == board.EffectFailed; n++ {
			effectID = fmt.Sprintf("merge-%s-a%d-r%d", id, t.Attempt, n)
		}
		pol := &policy.Engine{}
		for _, c := range checks {
			pol.Add(c)
		}
		factsNow := func(ctx context.Context, nb board.Board) (policy.Facts, error) {
			return policy.Facts{Board: nb, Now: time.Now()}, nil
		}
		if b.Effects[effectID] == nil {
			// Never today's result.json: the bytes recorded at submit, by their hash.
			r, err := SubmittedResult(e.blobs(), t.ArtifactsSHA256)
			if err != nil {
				return err
			}
			if r.PR == nil || r.PR.Number == 0 || r.PR.Repo == "" {
				return efkerr.New("RESULT_NO_PR", "result.json of run "+t.RunID+" names no pr {repo, number}")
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
			params, _ := json.Marshal(map[string]any{"repo": r.PR.Repo, "pr": r.PR.Number, "head_sha": t.VerifiedSHA, "artifacts_sha256": t.ArtifactsSHA256, "base": base})
			v, err := effect.Propose(ctx, s, reg, pol, factsNow, m, policy.Proposal{EffectID: effectID, Kind: MergeKind, Params: params, Task: board.Task{TaskID: id}})
			if err != nil {
				return err
			}
			if !v.Allow {
				return efkerr.New("POLICY_DENIED", effectID+": "+strings.Join(v.Reasons, "; "))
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

// prBase reads the PR's current base branch with EFK's merge token (read-only gh pr view).
func (e *cfgEnv) prBase(ctx context.Context, reg *effect.Registry, repo string, pr int) (string, error) {
	tok, err := sdlc.MergeToken(reg.Env.Secrets)
	if err != nil {
		return "", err
	}
	i, err := sdlc.View(ctx, tok, repo, pr)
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

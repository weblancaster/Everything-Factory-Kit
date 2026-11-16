// Package sdlc is the software-delivery pack: the `git.merge_pr` and `gh.pr_create` effect kinds
// and the `pr-gates` policy check. Push is worker-side (the worker's own git credentials); merge
// is an EFK effect executed by the kernel with EFK's token (GH_MERGE_TOKEN), which workers never
// receive (config check EFFECT_SECRET_IN_WORKER_ENV + worker.Env).
package sdlc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

const (
	MergeKind    = "git.merge_pr"
	PRCreateKind = "gh.pr_create"
	Pack         = "sdlc"
	MergeSecret  = "GH_MERGE_TOKEN"
	// PRSecret is gh.pr_create's own token, so creating PRs never needs merge rights.
	PRSecret = "GH_PR_TOKEN"
)

// MergeParams binds the merge to the verified result (artifacts_sha256) and the exact head commit.
type MergeParams struct {
	Repo            string `json:"repo"`
	PR              int    `json:"pr"`
	HeadSHA         string `json:"head_sha"`
	ArtifactsSHA256 string `json:"artifacts_sha256"`
	// Base is the PR's base branch at proposal time, checked against the applied sdlc.base_branches.
	Base string `json:"base,omitempty"`
}

type PRCreateParams struct {
	Repo  string `json:"repo"`
	Head  string `json:"head"`
	Base  string `json:"base"`
	Title string `json:"title"`
	Body  string `json:"body"`
}

const mergeSchema = `{"type":"object","additionalProperties":false,"required":["repo","pr","head_sha","artifacts_sha256"],
"properties":{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr":{"type":"integer","minimum":1},
"head_sha":{"type":"string","pattern":"^[0-9a-f]{6,64}$"},"artifacts_sha256":{"type":"string","minLength":1},"base":{"type":"string","pattern":"^[^-]"}}}`

const prCreateSchema = `{"type":"object","additionalProperties":false,"required":["repo","head","base","title"],
"properties":{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"head":{"type":"string","pattern":"^[^-]"},
"base":{"type":"string","pattern":"^[^-]"},"title":{"type":"string","minLength":1},"body":{"type":"string"}}}`

// Register adds the pack's kinds. exitCodes returns the applied `release.exit_codes` (gh exit
// code → outcome: "merged" | "merged_externally" | "head_moved" | "failed").
func Register(r *effect.Registry, exitCodes func() map[string]string) error {
	if err := r.Register(effect.Kind{Name: MergeKind, Pack: Pack, Reversibility: effect.Reversible, Schema: []byte(mergeSchema),
		Secrets: []string{MergeSecret}, Execute: mergeExec(exitCodes), Reconcile: mergeReconcile}); err != nil {
		return err
	}
	return r.Register(effect.Kind{Name: PRCreateKind, Pack: Pack, Reversibility: effect.Reversible, Schema: []byte(prCreateSchema),
		Secrets: []string{PRSecret}, Execute: prCreateExec})
}

// gh runs the gh CLI with only PATH/HOME and GH_TOKEN (never the caller's full environment).
func gh(ctx context.Context, tok string, args ...string) (stdout, stderr string, code int, err error) {
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME"), "GH_TOKEN=" + tok, "GH_PROMPT_DISABLED=1", "NO_COLOR=1"}
	var o, e bytes.Buffer
	cmd.Stdout, cmd.Stderr = &o, &e
	err = cmd.Run()
	var xe *exec.ExitError
	if errors.As(err, &xe) {
		return o.String(), e.String(), xe.ExitCode(), nil
	}
	return o.String(), e.String(), 0, err
}

func token(env effect.ExecEnv) (string, error) { return secret(env, MergeSecret) }

func secret(env effect.ExecEnv, name string) (string, error) {
	if env.Secrets != nil {
		if v, err := env.Secrets.Get(name); err == nil && v != "" {
			return v, nil
		}
	}
	return "", efkerr.New("MERGE_TOKEN_MISSING", name+" is not available to the effect executor")
}

func mergeExec(exitCodes func() map[string]string) effect.Executor {
	return func(ctx context.Context, _ string, raw json.RawMessage, env effect.ExecEnv) (json.RawMessage, error) {
		var p MergeParams
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		tok, err := token(env)
		if err != nil {
			return nil, err
		}
		// Re-read the PR right before merging: still on the bound base, CI all green.
		info, err := View(ctx, tok, p.Repo, p.PR)
		if err != nil {
			return nil, err
		}
		if p.Base != "" && info.Base != p.Base {
			return nil, efkerr.New("BASE_NOT_ALLOWED", fmt.Sprintf("%s#%d base is %s, bound %s", p.Repo, p.PR, info.Base, p.Base))
		}
		if bad := info.NotGreen(); len(bad) > 0 {
			return nil, efkerr.New("CHECKS_NOT_GREEN", fmt.Sprintf("%s#%d checks not green: %s", p.Repo, p.PR, strings.Join(bad, ", ")))
		}
		_, stderr, code, err := gh(ctx, tok, "pr", "merge", strconv.Itoa(p.PR), "--repo", p.Repo, "--squash", "--match-head-commit", p.HeadSHA)
		if err != nil {
			return nil, err
		}
		outcome := classify(code, stderr, exitCodes)
		switch outcome {
		case "merged":
			return json.RawMessage(`{"merged":true}`), nil
		case "merged_externally":
			return json.RawMessage(`{"merged":true,"merged_externally":true}`), nil
		case "head_moved":
			return nil, efkerr.New("HEAD_MOVED", fmt.Sprintf("%s#%d head is no longer %s", p.Repo, p.PR, p.HeadSHA))
		}
		return nil, fmt.Errorf("gh pr merge exit %d", code)
	}
}

// PRInfo is the part of `gh pr view --json baseRefName,statusCheckRollup` release relies on.
type PRInfo struct {
	Base   string `json:"baseRefName"`
	Checks []struct {
		Name       string `json:"name"`
		Context    string `json:"context"`
		Status     string `json:"status"`
		Conclusion string `json:"conclusion"`
		State      string `json:"state"`
	} `json:"statusCheckRollup"`
}

// NotGreen lists checks that are not finished successfully (neutral/skipped count as green).
func (i PRInfo) NotGreen() []string {
	var bad []string
	for _, c := range i.Checks {
		name := c.Name
		if name == "" {
			name = c.Context
		}
		ok := false
		switch {
		case c.State != "": // StatusContext
			ok = c.State == "SUCCESS"
		default: // CheckRun
			ok = c.Status == "COMPLETED" && (c.Conclusion == "SUCCESS" || c.Conclusion == "NEUTRAL" || c.Conclusion == "SKIPPED")
		}
		if !ok {
			bad = append(bad, name)
		}
	}
	return bad
}

// View reads base branch and check rollup of repo#pr with tok.
func View(ctx context.Context, tok, repo string, pr int) (PRInfo, error) {
	var i PRInfo
	out, _, code, err := gh(ctx, tok, "pr", "view", strconv.Itoa(pr), "--repo", repo, "--json", "baseRefName,statusCheckRollup")
	if err != nil {
		return i, err
	}
	if code != 0 {
		return i, fmt.Errorf("gh pr view exit %d", code)
	}
	if err := json.Unmarshal([]byte(out), &i); err != nil {
		return i, fmt.Errorf("gh pr view: %w", err)
	}
	return i, nil
}

// MergeToken reads the merge token from EFK's own secret source.
func MergeToken(s effect.SecretSource) (string, error) { return token(effect.ExecEnv{Secrets: s}) }

// mergeReconcile settles an interrupted merge from GitHub's view of the PR: MERGED at the bound
// head → executed; OPEN → never happened (effect_failed, so a new attempt can be proposed);
// MERGED at another head or CLOSED → failed with a reason a human must read.
func mergeReconcile(ctx context.Context, _ string, env effect.ExecEnv) (bool, json.RawMessage, error) {
	var p MergeParams
	if err := json.Unmarshal(env.Params, &p); err != nil || p.Repo == "" {
		return false, nil, fmt.Errorf("reconcile: bound params unavailable")
	}
	tok, err := token(env)
	if err != nil {
		return false, nil, err
	}
	out, _, code, err := gh(ctx, tok, "pr", "view", strconv.Itoa(p.PR), "--repo", p.Repo, "--json", "state,mergeCommit,headRefOid")
	if err != nil {
		return false, nil, err
	}
	if code != 0 {
		return false, nil, fmt.Errorf("gh pr view exit %d", code) // unknown: stay in flight, retry later
	}
	var v struct {
		State       string `json:"state"`
		HeadRefOid  string `json:"headRefOid"`
		MergeCommit *struct {
			Oid string `json:"oid"`
		} `json:"mergeCommit"`
	}
	if err := json.Unmarshal([]byte(out), &v); err != nil {
		return false, nil, fmt.Errorf("gh pr view: %w", err)
	}
	switch {
	case v.State == "MERGED" && v.HeadRefOid == p.HeadSHA:
		oc := map[string]any{"merged": true, "reconciled": true}
		if v.MergeCommit != nil {
			oc["merge_commit"] = v.MergeCommit.Oid
		}
		b, _ := json.Marshal(oc)
		return true, b, nil
	case v.State == "OPEN":
		return false, nil, effect.ErrNotExecuted
	}
	return false, nil, efkerr.New("RECONCILE_MISMATCH", fmt.Sprintf("%s#%d is %s at head %s, bound head %s", p.Repo, p.PR, v.State, v.HeadRefOid, p.HeadSHA))
}

// ghHeadMoved is gh's exact GraphQL error when --match-head-commit no longer matches.
const ghHeadMoved = "head branch was modified. review and try the merge again"

// classify maps gh's exit code and stderr to an outcome. Exit 0 is always "merged" and a
// non-zero code is never "merged": the configured release.exit_codes only refine failures
// (merged_externally | head_moved | failed), so config can't turn a merge into a failure or back.
func classify(code int, stderr string, exitCodes func() map[string]string) string {
	if code == 0 {
		return "merged"
	}
	if exitCodes != nil {
		switch o := exitCodes()[strconv.Itoa(code)]; o {
		case "merged_externally", "head_moved", "failed":
			return o
		}
	}
	low := strings.ToLower(stderr)
	switch {
	case strings.Contains(low, "already merged"):
		return "merged_externally"
	case strings.Contains(low, ghHeadMoved):
		return "head_moved"
	}
	return "failed"
}

func prCreateExec(ctx context.Context, _ string, raw json.RawMessage, env effect.ExecEnv) (json.RawMessage, error) {
	var p PRCreateParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	tok, err := secret(env, PRSecret)
	if err != nil {
		return nil, err
	}
	out, _, code, err := gh(ctx, tok, "pr", "create", "--repo", p.Repo, "--head", p.Head, "--base", p.Base, "--title", p.Title, "--body", p.Body, "--draft")
	if err != nil {
		return nil, err
	}
	if code != 0 {
		return nil, fmt.Errorf("gh pr create exit %d", code)
	}
	return json.Marshal(map[string]string{"url": strings.TrimSpace(out)})
}

// PRGates is the `pr-gates` check for git.merge_pr: the task must be verified_pass, the merge must
// carry the exact result EFK verified (artifacts_sha256), and a task blocked for BASELINE_RED never
// merges. Pure: reads only the proposal.
type PRGates struct{}

func (PRGates) ID() string               { return "sdlc.pr_gates" }
func (PRGates) Applies(kind string) bool { return kind == MergeKind }
func (PRGates) Evaluate(p policy.Proposal, _ policy.Facts) (bool, string) {
	var mp MergeParams
	if err := json.Unmarshal(p.Params, &mp); err != nil {
		return false, "pr-gates: params unreadable"
	}
	switch {
	case p.Task.TaskID == "":
		return false, "pr-gates: merge must name its task"
	case p.Task.LastError == "BASELINE_RED":
		return false, "pr-gates: BASELINE_RED on base"
	case p.Task.Status != board.StatusVerifiedPass:
		return false, "pr-gates: task " + p.Task.TaskID + " is " + p.Task.Status + ", not verified_pass"
	case mp.ArtifactsSHA256 != p.Task.ArtifactsSHA256:
		return false, "pr-gates: merge is not for the verified result"
	}
	return true, ""
}

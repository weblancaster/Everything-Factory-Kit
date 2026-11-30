// Package sdlc is the software-delivery pack: the `git.merge_pr` and `gh.pr_create` effect kinds
// and the `pr-gates` policy check. There are no GitHub tokens: push, PR creation and merge are EFK
// effects run by the kernel with the user's ambient `gh auth` login (keyring) and git credentials.
// Workers never get GH_* and run with GH_CONFIG_DIR pointed at an empty dir (worker.Env), so they
// cannot reach that login through gh. Preflight: `gh auth status` → GH_AUTH_MISSING.
package sdlc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

const (
	MergeKind    = "git.merge_pr"
	PRCreateKind = "gh.pr_create"
	Pack         = "sdlc"
)

// MergeParams binds the merge to the verified result (artifacts_sha256) and the exact head commit.
type MergeParams struct {
	Repo            string `json:"repo"`
	PR              int    `json:"pr"`
	HeadSHA         string `json:"head_sha"`
	ArtifactsSHA256 string `json:"artifacts_sha256"`
	// Base is the PR's base branch at proposal time, checked against the applied sdlc.base_branches.
	Base string `json:"base,omitempty"`
	// CheckFallbacks is the applied sdlc.check_fallbacks at proposal time (see PRInfo.Verdict).
	// omitempty keeps effects proposed without fallbacks byte-identical.
	CheckFallbacks map[string]string `json:"check_fallbacks,omitempty"`
}

type PRCreateParams struct {
	Repo  string `json:"repo"`
	Head  string `json:"head"`
	Base  string `json:"base"`
	Title string `json:"title"`
	Body  string `json:"body"`
	// Workspace, when set, is the checkout whose Head branch EFK pushes (git push origin Head)
	// with the ambient git credentials before opening the PR. HeadSHA, when set, must be that
	// branch's commit (the verified one).
	Workspace string `json:"workspace,omitempty"`
	HeadSHA   string `json:"head_sha,omitempty"`
}

const mergeSchema = `{"type":"object","additionalProperties":false,"required":["repo","pr","head_sha","artifacts_sha256"],
"properties":{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"pr":{"type":"integer","minimum":1},
"head_sha":{"type":"string","pattern":"^[0-9a-f]{6,64}$"},"artifacts_sha256":{"type":"string","minLength":1},"base":{"type":"string","pattern":"^[^-]"},
"check_fallbacks":{"type":"object","propertyNames":{"minLength":1},"additionalProperties":{"type":"string","minLength":1}}}}`

const prCreateSchema = `{"type":"object","additionalProperties":false,"required":["repo","head","base","title"],
"properties":{"repo":{"type":"string","pattern":"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},"head":{"type":"string","pattern":"^[^-]"},
"base":{"type":"string","pattern":"^[^-]"},"title":{"type":"string","minLength":1},"body":{"type":"string"},
"workspace":{"type":"string","pattern":"^/"},"head_sha":{"type":"string","pattern":"^[0-9a-f]{6,64}$"}}}`

// Register adds the pack's kinds. exitCodes returns the applied `release.exit_codes` (gh exit
// code → outcome: "merged" | "merged_externally" | "head_moved" | "failed").
func Register(r *effect.Registry, exitCodes func() map[string]string) error {
	if err := r.Register(effect.Kind{Name: MergeKind, Pack: Pack, Reversibility: effect.Reversible, Schema: []byte(mergeSchema),
		Execute: mergeExec(exitCodes), Reconcile: mergeReconcile}); err != nil {
		return err
	}
	return r.Register(effect.Kind{Name: PRCreateKind, Pack: Pack, Reversibility: effect.Reversible, Schema: []byte(prCreateSchema),
		Execute: prCreateExec})
}

// ghEnv is the environment gh runs with: EFK's own, so the user's ambient login (keyring,
// GH_CONFIG_DIR, GH_HOST) applies; prompts and colour off.
func ghEnv() []string {
	return append(os.Environ(), "GH_PROMPT_DISABLED=1", "NO_COLOR=1")
}

// gh runs the gh CLI under the ambient login.
func gh(ctx context.Context, args ...string) (stdout, stderr string, code int, err error) {
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.Env = ghEnv()
	var o, e bytes.Buffer
	cmd.Stdout, cmd.Stderr = &o, &e
	err = cmd.Run()
	var xe *exec.ExitError
	if errors.As(err, &xe) {
		return o.String(), e.String(), xe.ExitCode(), nil
	}
	return o.String(), e.String(), 0, err
}

// AuthCheck is the preflight every sdlc effect runs: `gh auth status` must succeed.
func AuthCheck(ctx context.Context) error {
	_, stderr, code, err := gh(ctx, "auth", "status")
	if err != nil || code != 0 {
		msg := strings.TrimSpace(stderr)
		if err != nil {
			msg = err.Error()
		}
		return efkerr.New("GH_AUTH_MISSING", "gh is not logged in for the EFK process: "+msg)
	}
	return nil
}

func mergeExec(exitCodes func() map[string]string) effect.Executor {
	return func(ctx context.Context, _ string, raw json.RawMessage, env effect.ExecEnv) (json.RawMessage, error) {
		var p MergeParams
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		if err := AuthCheck(ctx); err != nil {
			return nil, err
		}
		// Re-read the PR right before merging: still on the bound base, CI all green.
		info, err := View(ctx, p.Repo, p.PR)
		if err != nil {
			return nil, err
		}
		if p.Base != "" && info.Base != p.Base {
			return nil, efkerr.New("BASE_NOT_ALLOWED", fmt.Sprintf("%s#%d base is %s, bound %s", p.Repo, p.PR, info.Base, p.Base))
		}
		if bad := info.NotGreenWith(p.CheckFallbacks); len(bad) > 0 {
			return nil, efkerr.New("CHECKS_NOT_GREEN", fmt.Sprintf("%s#%d checks not green: %s", p.Repo, p.PR, strings.Join(bad, ", ")))
		}
		_, stderr, code, err := gh(ctx, "pr", "merge", strconv.Itoa(p.PR), "--repo", p.Repo, "--squash", "--match-head-commit", p.HeadSHA)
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

type checkRef struct {
	Name       string `json:"name"`
	Context    string `json:"context"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
	State      string `json:"state"`
	// CompletedAt is a CheckRun's finish time (RFC 3339); empty for StatusContexts.
	CompletedAt string `json:"completedAt"`
}

// fallbackAppearGrace is how long a failed check waits for its absent fallback check to appear in
// the rollup. A fallback job that depends on the failed one is created a few seconds after it
// finishes; without the wait, a release that reads the rollup in that gap fails the merge.
const fallbackAppearGrace = 2 * time.Minute

// nowFn is the clock Verdict reads; tests pin it.
var nowFn = time.Now

// withinGrace: the failed check finished less than fallbackAppearGrace ago. A timestamp more than
// fallbackAppearGrace in the future (bad clock or bad data) gets no grace, so the wait stays bounded.
func withinGrace(now, completedAt time.Time) bool {
	if completedAt.IsZero() {
		return false
	}
	d := now.Sub(completedAt)
	return d < fallbackAppearGrace && d > -fallbackAppearGrace
}

// PRInfo is the part of `gh pr view --json baseRefName,statusCheckRollup,mergeable,state,headRefOid` release relies on.
type PRInfo struct {
	Base   string     `json:"baseRefName"`
	Checks []checkRef `json:"statusCheckRollup"`
	// Mergeable is MERGEABLE, CONFLICTING or UNKNOWN (GitHub still computing); State is OPEN, CLOSED or MERGED.
	Mergeable string `json:"mergeable"`
	State     string `json:"state"`
	// HeadRefOid is the PR's current head commit.
	HeadRefOid string `json:"headRefOid"`
}

func (c checkRef) label() string {
	if c.Name != "" {
		return c.Name
	}
	return c.Context
}

// pending reports a check that has not finished yet (as opposed to finished unsuccessfully).
func (c checkRef) pending() bool {
	if c.State != "" { // StatusContext
		return c.State == "PENDING" || c.State == "EXPECTED"
	}
	return c.Status != "COMPLETED" // CheckRun still QUEUED / IN_PROGRESS / ...
}

func (c checkRef) green() bool {
	if c.State != "" {
		return c.State == "SUCCESS"
	}
	return c.Status == "COMPLETED" && (c.Conclusion == "SUCCESS" || c.Conclusion == "NEUTRAL" || c.Conclusion == "SKIPPED")
}

// ValidFallbacks returns the usable entries of a check_fallbacks map: entries with an empty key or
// value, a self-map (X -> X) or a chain (a value that is also a key) are dropped, so an invalid
// map degrades to "no fallback" rather than to a weaker gate. Config validation rejects them too.
func ValidFallbacks(fallbacks map[string]string) map[string]string {
	out := map[string]string{}
	for x, y := range fallbacks {
		if x == "" || y == "" || x == y {
			continue
		}
		if _, chained := fallbacks[y]; chained {
			continue
		}
		out[x] = y
	}
	return out
}

// Verdict classifies the rollup into failed (bad) and still-running (pending) checks.
//
// Fallback rule (fallbacks maps check X -> fallback check Y, from sdlc.check_fallbacks):
//   - X not green and Y present and green: X is satisfied.
//   - X not green and Y pending: X is pending (wait), not a failure.
//   - X failed and Y absent, X completed under fallbackAppearGrace ago: X is pending (Y's job may
//     still be starting). X's latest completedAt across instances counts; a missing or unparseable
//     completedAt (StatusContexts have none) gets no grace.
//   - X not green and Y absent (outside the grace) or failed: X keeps its own verdict (failed -> bad, running -> pending).
//   - Y itself is always evaluated as an ordinary check: a red Y blocks even when X is green.
//     Mapping an independent required check (e.g. {ci: lint}) as a fallback is unsupported: it can
//     only ever make the gate stricter for Y, never hide Y.
//
// Duplicate-named checks (re-runs) are judged by their worst instance: any failed instance is
// failed, else any pending instance is pending. Invalid entries are ignored (see ValidFallbacks).
// With no fallbacks every non-green check is bad or pending, as before. NotGreen(With) and
// Pending(With) are both derived from this one function, so merge and release cannot disagree.
func (i PRInfo) Verdict(fallbacks map[string]string) (bad, pending []string) {
	fallbacks = ValidFallbacks(fallbacks)
	const green, pend, fail = 0, 1, 2
	state := map[string]int{}
	completed := map[string]time.Time{} // latest completedAt per label
	var order []string
	for _, c := range i.Checks {
		n := c.label()
		s := green
		switch {
		case c.green():
		case c.pending():
			s = pend
		default:
			s = fail
		}
		old, seen := state[n]
		if !seen {
			order = append(order, n)
		}
		if !seen || s > old {
			state[n] = s
		}
		if at, err := time.Parse(time.RFC3339, c.CompletedAt); err == nil && s == fail && at.After(completed[n]) {
			completed[n] = at // grace is timed from failed instances only
		}
	}
	now := nowFn()
	for _, name := range order {
		s := state[name]
		if s == green {
			continue
		}
		if y, ok := fallbacks[name]; ok {
			if fs, ok := state[y]; ok {
				if fs == green {
					continue
				}
				if fs == pend {
					pending = append(pending, name)
					continue
				}
			} else if at := completed[name]; s == fail && withinGrace(now, at) {
				pending = append(pending, name)
				continue
			}
		}
		if s == pend {
			pending = append(pending, name)
		} else {
			bad = append(bad, name)
		}
	}
	return bad, pending
}

// NotGreen lists checks that are not finished successfully (neutral/skipped count as green).
func (i PRInfo) NotGreen() []string { return i.NotGreenWith(nil) }

// NotGreenWith is NotGreen under the fallback rule of Verdict: failed, then pending checks.
func (i PRInfo) NotGreenWith(fallbacks map[string]string) []string {
	bad, pend := i.Verdict(fallbacks)
	return append(bad, pend...)
}

// Pending lists checks still running; it is empty when any check has failed, because a failure
// is final (CHECKS_NOT_GREEN) whatever else is still running.
func (i PRInfo) Pending() []string { return i.PendingWith(nil) }

// PendingWith is Pending under the fallback rule of Verdict.
func (i PRInfo) PendingWith(fallbacks map[string]string) []string {
	bad, pend := i.Verdict(fallbacks)
	if len(bad) > 0 {
		return nil
	}
	return pend
}

// View reads base branch and check rollup of repo#pr under the ambient login.
func View(ctx context.Context, repo string, pr int) (PRInfo, error) {
	var i PRInfo
	out, _, code, err := gh(ctx, "pr", "view", strconv.Itoa(pr), "--repo", repo, "--json", "baseRefName,statusCheckRollup,mergeable,state,headRefOid")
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

// mergeReconcile settles an interrupted merge from GitHub's view of the PR: MERGED at the bound
// head → executed; OPEN → never happened (effect_failed, so a new attempt can be proposed);
// MERGED at another head or CLOSED → failed with a reason a human must read.
func mergeReconcile(ctx context.Context, _ string, env effect.ExecEnv) (bool, json.RawMessage, error) {
	var p MergeParams
	if err := json.Unmarshal(env.Params, &p); err != nil || p.Repo == "" {
		return false, nil, fmt.Errorf("reconcile: bound params unavailable")
	}
	if err := AuthCheck(ctx); err != nil {
		return false, nil, err
	}
	out, _, code, err := gh(ctx, "pr", "view", strconv.Itoa(p.PR), "--repo", p.Repo, "--json", "state,mergeCommit,headRefOid")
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

func prCreateExec(ctx context.Context, _ string, raw json.RawMessage, _ effect.ExecEnv) (json.RawMessage, error) {
	var p PRCreateParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if !strings.HasPrefix(p.Head, "efk/") {
		return nil, efkerr.New("PR_HEAD_NOT_EFK", fmt.Sprintf("refusing to push/open a PR for branch %q: EFK only opens PRs for efk/ branches", p.Head))
	}
	if err := AuthCheck(ctx); err != nil {
		return nil, err
	}
	if p.Workspace != "" {
		if err := push(ctx, p); err != nil {
			return nil, err
		}
	}
	// A retried attempt finds its earlier PR still open: reuse it (the push above already
	// updated its head) instead of failing on `gh pr create`.
	lout, lerr, lcode, err := gh(ctx, "pr", "list", "--repo", p.Repo, "--head", p.Head, "--base", p.Base, "--state", "open", "--json", "number,url,headRefName,isCrossRepository")
	if err != nil {
		return nil, err
	}
	if lcode != 0 {
		return nil, fmt.Errorf("gh pr list exit %d: %s", lcode, strings.TrimSpace(lerr))
	}
	var open []struct {
		Number            int    `json:"number"`
		URL               string `json:"url"`
		HeadRefName       string `json:"headRefName"`
		IsCrossRepository bool   `json:"isCrossRepository"`
	}
	if err := json.Unmarshal([]byte(lout), &open); err != nil {
		return nil, fmt.Errorf("gh pr list: %w", err)
	}
	var same []int
	for i, o := range open {
		if !o.IsCrossRepository && o.HeadRefName == p.Head {
			same = append(same, i)
		}
	}
	if len(same) > 1 {
		return nil, efkerr.New("PR_AMBIGUOUS", fmt.Sprintf("%d open PRs in %s have head %s into %s", len(same), p.Repo, p.Head, p.Base))
	}
	if len(same) == 1 {
		o := open[same[0]]
		_, eerr, ecode, err := gh(ctx, "pr", "edit", strconv.Itoa(o.Number), "--repo", p.Repo, "--title", p.Title, "--body", p.Body)
		if err != nil {
			return nil, err
		}
		if ecode != 0 {
			return nil, fmt.Errorf("gh pr edit exit %d: %s", ecode, strings.TrimSpace(eerr))
		}
		return json.Marshal(map[string]any{"url": o.URL, "number": o.Number})
	}
	out, stderr, code, err := gh(ctx, "pr", "create", "--repo", p.Repo, "--head", p.Head, "--base", p.Base, "--title", p.Title, "--body", p.Body)
	if err != nil {
		return nil, err
	}
	if code != 0 {
		return nil, fmt.Errorf("gh pr create exit %d: %s", code, strings.TrimSpace(stderr))
	}
	url := strings.TrimSpace(out)
	if i := strings.LastIndex(url, "\n"); i >= 0 {
		url = strings.TrimSpace(url[i+1:])
	}
	n, _ := strconv.Atoi(url[strings.LastIndex(url, "/")+1:])
	return json.Marshal(map[string]any{"url": url, "number": n})
}

// gitNeutralize turns off hooks and the fsmonitor command for a kernel git process: the workspace
// is worker-writable, so a hook or fsmonitor it planted must not run as the kernel's user.
// core.sshCommand is left alone: legitimate global SSH setups use it.
var gitNeutralize = []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"}

var remoteRepoRE = regexp.MustCompile(`^(?:https://(?:[^/@]+@)?github\.com/|ssh://git@github\.com/|git@github\.com:)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$`)

// pushTarget validates the raw remote.origin.url and returns the literal URL to push to: a GitHub
// HTTPS/SSH URL whose owner/repo equals repo, or an absolute local path / file:// URL.
func pushTarget(raw, repo string) (string, error) {
	u := strings.TrimSpace(raw)
	bad := func(why string) (string, error) {
		return "", fmt.Errorf("refusing to push: remote.origin.url %q %s", u, why)
	}
	switch {
	case u == "":
		return bad("is empty")
	case strings.HasPrefix(u, "-"):
		return bad("starts with '-'")
	case strings.HasPrefix(u, "file://"):
		if len(u) == len("file://") {
			return bad("has no path")
		}
		return u, nil
	}
	if m := remoteRepoRE.FindStringSubmatch(u); m != nil {
		if strings.EqualFold(m[1]+"/"+m[2], repo) {
			return u, nil
		}
		return bad("is not " + repo)
	}
	if strings.Contains(u, "://") || strings.Contains(u, "@") {
		return bad("is not a GitHub URL for " + repo + " or a local path")
	}
	if !filepath.IsAbs(u) {
		return bad("is not an absolute path")
	}
	return u, nil
}

// push sends the worker's branch from its workspace with the ambient git credentials, after
// checking the branch is at the bound (verified) commit. It pushes to the literal remote.origin.url
// (not the name `origin`), so a worker-planted remote.origin.pushurl is ignored.
func push(ctx context.Context, p PRCreateParams) error {
	git := func(args ...string) (string, error) {
		full := append(slices.Clone(gitNeutralize), "-C", p.Workspace)
		c := exec.CommandContext(ctx, "git", append(full, args...)...)
		c.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
		b, err := c.CombinedOutput()
		return strings.TrimSpace(string(b)), err
	}
	if p.HeadSHA != "" {
		got, err := git("rev-parse", "--verify", "refs/heads/"+p.Head)
		if err != nil || got != p.HeadSHA {
			return efkerr.New("HEAD_MOVED", fmt.Sprintf("branch %s is at %q, bound %s", p.Head, got, p.HeadSHA))
		}
	}
	raw, err := git("config", "--get", "remote.origin.url")
	if err != nil {
		return fmt.Errorf("git config remote.origin.url: %v: %s", err, raw)
	}
	url, err := pushTarget(raw, p.Repo)
	if err != nil {
		return err
	}
	if out, err := git("push", "--", url, "refs/heads/"+p.Head+":refs/heads/"+p.Head); err != nil {
		return fmt.Errorf("git push %s: %v: %s", p.Head, err, out)
	}
	// Pushing to a URL, unlike `git push origin`, leaves refs/remotes/origin/<head> alone; record the
	// push there so tooling that asks "is this branch on a remote?" (teardown's unpushed count) agrees.
	sha, err := git("rev-parse", "--verify", "refs/heads/"+p.Head)
	if err == nil {
		_, err = git("update-ref", "refs/remotes/origin/"+p.Head, sha)
	}
	if err != nil {
		return fmt.Errorf("git update-ref refs/remotes/origin/%s: %v", p.Head, err)
	}
	return nil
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

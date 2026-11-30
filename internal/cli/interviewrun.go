package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/compile"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// clarifyRunTimeout bounds one follow-up run of the agent CLI (a test seam).
var clarifyRunTimeout = 5 * time.Minute

// clarifyLockWait is how long --run waits for another --run of this interview before
// INTERVIEW_CLARIFY_BUSY (a test seam).
var clarifyLockWait = 200 * time.Millisecond

// intentRunDir names the intent-level run dir; "_" never starts a workflow id, so it cannot collide.
const intentRunDir = "_intent"

// clarifyRun implements `efk interview clarify [--workflow ID] --run`: it runs the human's agent
// CLI once, non-interactively, on the follow-up prompt and ingests the questions it writes, exactly
// as `clarify [--workflow ID] <file>` would. With --workflow it is that workflow's pass (its gap
// questions answered first); without, the optional intent-level pass. The harness is the
// interview's harness answer, else the first agent CLI on PATH (init's order). The run lives in
// <dir>/interview/clarify/<id|_intent>/ (capsule.md, result.json, run.log); its env is PATH and
// HOME only (worker.Env also sets GH_CONFIG_DIR to an empty dir, so gh sees no login). Any
// failure ingests nothing and leaves the pass undone; a second concurrent --run gets
// INTERVIEW_CLARIFY_BUSY.
func (f ivFiles) clarifyRun(id string, out io.Writer) error {
	// One --run per interview at a time (any workflow or the intent pass, from any process): the
	// run dir is recreated and state.json is read, then rewritten on ingest. The OS drops the lock
	// if this process dies.
	if err := os.MkdirAll(filepath.Join(f.dir, "interview"), 0o755); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), clarifyLockWait)
	l, err := lock.Acquire(ctx, filepath.Join(f.dir, "interview", "clarify.lock"))
	cancel()
	if err != nil {
		return efkerr.New("INTERVIEW_CLARIFY_BUSY", "another `efk interview clarify --run` is running for "+f.dir)
	}
	defer func() { _ = l.Release() }()
	s, err := f.load()
	if err != nil {
		return err
	}
	prompt, dirName := "", intentRunDir
	if id != "" {
		w, err := f.probeTarget(id)
		if err != nil {
			return err
		}
		prompt, dirName = workflowClarifyPrompt(w), id
	} else {
		prompt = clarifyPrompt(s.Intent())
	}
	b, h, err := f.runAgentOnce(s, prompt, dirName)
	if err != nil {
		return err
	}
	res := map[string]any{"harness": h}
	if id != "" {
		n, err := f.ingestWorkflowClarify(id, b)
		if err != nil {
			return err
		}
		res["added"], res["workflow"] = n, id
	} else {
		n, err := f.ingestIntentClarify(b)
		if err != nil {
			return err
		}
		res["added"] = n
	}
	return writeJSON(out, res)
}

// runAgentOnce writes prompt as <dir>/interview/clarify/<name>/capsule.md, runs the picked
// harness on it and returns the result.json it wrote and the harness id.
func (f ivFiles) runAgentOnce(s *interview.State, prompt, name string) ([]byte, string, error) {
	picked := compile.DetectHarnesses(s.Intent().Harnesses, exec.LookPath)
	if len(picked) == 0 {
		return nil, "", efkerr.New("INTERVIEW_NO_HARNESS", "no agent CLI on PATH (pi, hermes, claude, codex)")
	}
	h := picked[0]
	a, err := harness.Get(h)
	if err != nil {
		return nil, "", err
	}
	runDir, err := filepath.Abs(filepath.Join(f.dir, "interview", "clarify", name))
	if err != nil {
		return nil, "", err
	}
	if err := os.RemoveAll(runDir); err != nil {
		return nil, "", err
	}
	if err := os.MkdirAll(runDir, 0o755); err != nil {
		return nil, "", err
	}
	capsule, result, logPath := filepath.Join(runDir, "capsule.md"), filepath.Join(runDir, "result.json"), filepath.Join(runDir, "run.log")
	body := prompt + "\n\nWrite ONLY that JSON to " + result + ", then stop. Do not create or change any other file.\n"
	if err := os.WriteFile(capsule, []byte(body), 0o644); err != nil {
		return nil, "", err
	}
	sp, err := a.Build(harness.Invocation{CapsulePath: capsule, RunDir: runDir, Workspace: runDir})
	if err != nil {
		return nil, "", err
	}
	for p, b := range sp.Files {
		if err := os.WriteFile(p, b, 0o600); err != nil {
			return nil, "", err
		}
	}
	prefix, err := f.maskPrefix()
	if err != nil {
		return nil, "", err
	}
	env, err := worker.Env(os.Environ(), []string{"PATH", "HOME"}, nil, nil)
	if err != nil {
		return nil, "", err
	}
	logf, err := os.Create(logPath)
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = logf.Close() }()
	res, err := worker.Run(context.Background(), worker.Spec{Argv: sp.Argv, Prefix: prefix, Dir: runDir, Env: env, Log: logf, Timeout: clarifyRunTimeout})
	if err != nil {
		return nil, "", err
	}
	if res.TimedOut {
		return nil, "", efkerr.New("INTERVIEW_CLARIFY_TIMEOUT", fmt.Sprintf("%s did not finish within %s; log: %s", h, clarifyRunTimeout, logPath))
	}
	if res.Code != 0 {
		return nil, "", efkerr.New("INTERVIEW_CLARIFY_RUN_FAILED", fmt.Sprintf("%s exited %d; log: %s", h, res.Code, logPath))
	}
	// The agent writes result.json: read it confined (regular file, no links, capped), never with
	// os.ReadFile, which blocks forever on a FIFO and would hold clarify.lock (review r1 of PR #537).
	b, err := readConfined(runDir, "result.json", 1<<20)
	if errors.Is(err, os.ErrNotExist) {
		return nil, "", efkerr.New("INTERVIEW_CLARIFY_RUN_FAILED", fmt.Sprintf("%s exited 0 without writing %s; log: %s", h, result, logPath))
	} else if err != nil {
		return nil, "", efkerr.New("INTERVIEW_CLARIFY_RUN_FAILED", fmt.Sprintf("%s wrote an unreadable %s (%v); log: %s", h, result, err, logPath))
	}
	return b, h, nil
}

// ingestIntentClarify adds an intent-level follow-up reply's questions and marks the pass done.
func (f ivFiles) ingestIntentClarify(b []byte) (int, error) {
	s, err := f.load()
	if err != nil {
		return 0, err
	}
	qs, err := interview.ParseClarify(b, s)
	if err != nil {
		return 0, err
	}
	n := s.AddExtra(qs)
	s.IntentProbed = true
	return n, f.save(s)
}

// maskPrefix is worker.MaskPrefix() when the factory's applied config turns
// sandbox.mask_credentials on (SANDBOX_UNAVAILABLE when it cannot mask), else nil. Before the
// first `efk apply` there is no applied config, so the run is unmasked.
func (f ivFiles) maskPrefix() ([]string, error) {
	ctx := context.Background()
	s := store.Open(f.dir, store.Options{})
	defer func() { _ = s.Close(ctx) }()
	applied, _, err := config.Applied(ctx, s, eventlog.Blobs{Dir: filepath.Join(f.dir, "blobs", "sha256")})
	if err != nil {
		return nil, err
	}
	if !applied.MaskCredentials() {
		return nil, nil
	}
	return worker.MaskPrefix(maskOptsFor(ctx, applied.Folder(), filepath.Dir(f.dir)))
}

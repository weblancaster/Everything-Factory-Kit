package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sort"
	"syscall"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

// Daemon implements `efk daemon [--once] [--interval 30s]`: the factory loop. Each tick drives
// every task one step with the same verbs a human would run:
//
//	queued (PLAN)     → `efk next --task` in a throwaway detached worktree (the planner writes a plan, not code);
//	                    if the main checkout changed anyway, the run fails with PLAN_TOUCHED_REPO
//	submitted (PLAN)  → its plan.md becomes a draft plan (plan_added) awaiting `efk plan approve`
//	queued (PRODUCE)  → git worktree .worktrees/<task> on branch efk/<task> → `efk next --task`
//	submitted         → `efk verify` (EFK runs the gates, never the worker)
//	verified_fail     → `efk requeue` while attempts remain (the reducer blocks for a human after)
//	verified_pass     → `efk release` (push + PR + merge effects; tiers above AUTO wait for `efk approve`)
//
// The daemon never approves anything. One daemon per factory (locks/daemon.lock).
func Daemon(reg *effect.Registry, checks ...policy.Check) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		if len(args) > 0 && (args[0] == "install" || args[0] == "uninstall" || args[0] == "status") {
			return daemonService(args, out, errw)
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("daemon", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		once := fs.Bool("once", false, "run one tick and exit")
		interval := fs.Duration("interval", 30*time.Second, "time between ticks")
		timeout := fs.Duration("timeout", 30*time.Minute, "worker wall clock")
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk daemon [--once] [--interval 30s] [--timeout 30m] [--dir D] | install | uninstall | status")
		}
		if isWorker() {
			return efkerr.New("WORKER_FORBIDDEN", "workers cannot run the daemon")
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := os.MkdirAll(filepath.Join(filepath.Clean(e.dir), "locks"), 0o755); err != nil {
			return err
		}
		lctx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		l, err := lock.Acquire(lctx, filepath.Join(filepath.Clean(e.dir), "locks", "daemon.lock"))
		cancel()
		if err != nil {
			return efkerr.New("DAEMON_RUNNING", "another efk daemon holds "+filepath.Join(e.dir, "locks", "daemon.lock"))
		}
		defer func() { _ = l.Release() }()
		d := &daemon{e: e, reg: reg, checks: checks, out: out, timeout: *timeout, skip: map[string]string{}}
		for {
			if err := d.tick(ctx); err != nil {
				return err
			}
			if *once {
				return nil
			}
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(*interval):
			}
		}
	}
}

type daemon struct {
	e       *cfgEnv
	reg     *effect.Registry
	checks  []policy.Check
	out     io.Writer
	timeout time.Duration
	// skip remembers task@status pairs whose step failed with a non-retryable error this process,
	// so the loop does not hammer them every tick (a human acts, then the status changes).
	skip map[string]string
}

func (d *daemon) log(step, task string, err error, extra map[string]any) {
	m := map[string]any{"ts": time.Now().UTC().Format(time.RFC3339), "step": step, "task_id": task}
	for k, v := range extra {
		m[k] = v
	}
	if err != nil {
		var ee *efkerr.Error
		if errors.As(err, &ee) {
			m["error_code"] = ee.Code
		}
		m["error"] = err.Error()
	}
	_ = writeJSON(d.out, m)
}

// call runs a verb in-process with the daemon's --dir/--config and returns its JSON output.
func (d *daemon) call(fn VerbFunc, args ...string) (map[string]any, error) {
	args = append(args, "--dir", d.e.dir)
	var buf, ebuf bytes.Buffer
	err := fn(args, &buf, &ebuf)
	var m map[string]any
	_ = json.Unmarshal(buf.Bytes(), &m)
	return m, err
}

func (d *daemon) tick(ctx context.Context) error {
	b, err := d.e.store().Board(ctx)
	if err != nil {
		return err
	}
	_, applied, _, err := d.e.load(ctx)
	if err != nil {
		return err
	}
	if applied == nil {
		return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
	}
	ids := make([]string, 0, len(b.Tasks))
	for id := range b.Tasks {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if ctx.Err() != nil {
			return nil
		}
		t := b.Tasks[id]
		if d.skip[id] == t.Status {
			continue
		}
		if t.Stage == "PLAN_REVIEW" && reviewRole(applied) == "" && (t.Status == board.StatusQueued || t.Status == board.StatusVerifiedFail) {
			err := cancelTask(d.e, t, "PLAN_REVIEW_ROLE_REMOVED")
			d.log("cancel_review", id, err, map[string]any{"task_id": id, "error_code": "PLAN_REVIEW_ROLE_REMOVED"})
			continue
		}
		var step string
		var res map[string]any
		var err error
		switch t.Status {
		case board.StatusQueued:
			r, ok := applied.Roles[t.Role]
			if !ok || (r.Stage != "" && r.Stage != "PRODUCE" && r.Stage != "PLAN" && r.Stage != "PLAN_REVIEW") {
				continue
			}
			step = "produce"
			if r.Stage == "PLAN" || r.Stage == "PLAN_REVIEW" {
				step = "plan"
				res, err = d.plan(t)
			} else {
				res, err = d.produce(t)
			}
		case board.StatusSubmitted:
			if t.Stage == "PLAN" {
				step = "ingest_plan"
				res, err = ingestPlan(d.e, t)
				break
			}
			if t.Stage == "PLAN_REVIEW" {
				step = "ingest_review"
				res, err = ingestReview(d.e, t)
				break
			}
			step = "verify"
			res, err = d.call(Verify(d.reg), id)
		case board.StatusVerifiedFail:
			step = "requeue"
			res, err = d.call(TaskVerb("requeue"), id)
		case board.StatusVerifiedPass:
			if t.Stage == "PLAN_REVIEW" {
				continue // a review verdict is recorded on the plan; nothing to release
			}
			if t.Stage == "PLAN" {
				continue // the draft plan it produced waits for a human; nothing to release
			}
			step = "release"
			res, err = d.call(Release(d.reg, d.checks...), id)
		default:
			continue
		}
		d.log(step, id, err, res)
		if err != nil && !isChecksPending(err) {
			d.skip[id] = t.Status
		}
	}
	return nil
}

// produce gives the task its own worktree on branch efk/<task> (reused across attempts) and runs
// one worker there.
func (d *daemon) produce(t *board.Task) (map[string]any, error) {
	root, err := filepath.Abs(".")
	if err != nil {
		return nil, err
	}
	ws := filepath.Join(root, ".worktrees", t.TaskID)
	if _, err := os.Stat(ws); errors.Is(err, os.ErrNotExist) {
		cmd := exec.Command("git", "worktree", "add", "-q", "-B", "efk/"+t.TaskID, ws, "HEAD")
		if b, err := cmd.CombinedOutput(); err != nil {
			return nil, efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("git worktree add %s: %v: %s", ws, err, bytes.TrimSpace(b)))
		}
	}
	return d.call(Next(d.reg), "--role", t.Role, "--task", t.TaskID, "--workspace", ws, "--settle", "--timeout", d.timeout.String())
}

// plan runs a PLAN-stage worker in a throwaway detached worktree outside the repo (removed after),
// so a planner harness never runs in the main checkout. If the main checkout's `git status
// --porcelain` changes across the run anyway, the run fails verification with PLAN_TOUCHED_REPO.
func (d *daemon) plan(t *board.Task) (map[string]any, error) {
	before, err := porcelain()
	if err != nil {
		return nil, efkerr.New("WORKSPACE_FAILED", "git status: "+err.Error())
	}
	parent, err := os.MkdirTemp("", "efk-plan-")
	if err != nil {
		return nil, err
	}
	ws := filepath.Join(parent, t.TaskID)
	defer func() {
		_ = exec.Command("git", "worktree", "remove", "--force", ws).Run()
		_ = os.RemoveAll(parent)
		_ = exec.Command("git", "worktree", "prune").Run()
	}()
	if b, err := exec.Command("git", "worktree", "add", "-q", "--detach", ws, "HEAD").CombinedOutput(); err != nil {
		return nil, efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("git worktree add %s: %v: %s", ws, err, bytes.TrimSpace(b)))
	}
	res, err := d.call(Next(d.reg), "--role", t.Role, "--task", t.TaskID, "--workspace", ws, "--settle", "--timeout", d.timeout.String())
	after, perr := porcelain()
	if perr == nil && after == before {
		return res, err
	}
	b, berr := d.e.store().Board(context.Background())
	if berr != nil {
		return res, berr
	}
	if cur := b.Tasks[t.TaskID]; cur != nil && cur.Status == board.StatusSubmitted {
		return failPlan(d.e, cur, "PLAN_TOUCHED_REPO", "the planner or plan reviewer changed the main checkout (git status --porcelain differs)")
	}
	return res, efkerr.New("PLAN_TOUCHED_REPO", "the planner or plan reviewer changed the main checkout (git status --porcelain differs)")
}

func porcelain() (string, error) {
	b, err := exec.Command("git", "status", "--porcelain").Output()
	return string(b), err
}

// isChecksPending: CI still running is a wait; the task is retried on a later tick.
func isChecksPending(err error) bool {
	var e *efkerr.Error
	return errors.As(err, &e) && e.Code == "CHECKS_PENDING"
}

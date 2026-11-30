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
	"os/signal"
	"path/filepath"
	"sort"
	"sync"
	"syscall"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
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
//	routine due       → plan_added, plan_approved, task_queued…, schedule_fired (one Mutate each; see routinefire.go)
//	verified_pass     → `efk release` (push + PR + merge effects). A merge, or the PR it needs, that waits for a
//	                    yes (tier or applied effects.<kind>.tier floor) is logged once as `waiting` and released
//	                    on the first tick after `efk approve`; no GitHub call while it waits
//
// The daemon never writes a yes on the human's behalf, except firings of a routine a human
// approved. A merge it executes with no recorded yes is a policy execution (the attempting
// effect_approved records approved_via "policy" and its basis), and its events carry
// actor.session "daemon:<pid>". One daemon per factory (locks/daemon.lock).
//
// limits.max_workers (operational, read every tick) caps how many queued steps (worker runs) run
// at once. At 1 a queued step runs inline in the tick, exactly as before. Above 1 each queued
// step runs in its own goroutine (lowest free worker slot, logged as "worker"), while the
// bookkeeping steps stay sequential on the tick. --once and shutdown wait for in-flight runs.
// PLAN_TOUCHED_REPO stays a per-run before/after check of the main checkout: a change there while
// plan runs overlap fails every overlapping plan run (fail-closed, no attribution).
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
		// Events this loop writes (its own and those of the verbs it runs in-process) carry
		// actor.session daemon:<pid>. Reset after in-flight runs settle (defers run last-in first-out).
		daemonSession = fmt.Sprintf("daemon:%d", os.Getpid())
		defer func() { daemonSession = "" }()
		d := &daemon{e: e, reg: reg, checks: checks, out: out, errw: errw, timeout: *timeout, skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
		defer d.wg.Wait() // --once, errors and shutdown all wait for in-flight runs to settle
		// Heartbeat for `efk daemon status`, best effort. It runs beside the loop so a long synchronous
		// worker run (max_workers 1) still looks alive: the app must never restart a busy daemon.
		_ = touchDaemonTick(e.dir, *interval)
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-time.After(*interval):
					_ = touchDaemonTick(e.dir, *interval)
				}
			}
		}()
		if !*once { // resource samples need a window; one tick has none
			defer startResources(ctx, e)()
		}
		if err := d.recordBaseline(ctx); err != nil { // EFK merges already on the board never sync
			return err
		}
		d.sweep(ctx, sweepOpts{Gates: true}) // reclaim runs orphaned by a crash, restart or kill
		for {
			if err := d.tick(ctx); err != nil {
				if ctx.Err() != nil { // a signal cancelled the tick mid-flight: that is a shutdown, not a failure
					return nil
				}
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
	errw    io.Writer // the daemon's own stderr (a service appends it to .factory/daemon.log); nil writes nothing
	timeout time.Duration
	// mu guards skip, busy, reservedWarned and writes to out and errw (each line is written whole).
	mu sync.Mutex
	// skip remembers task@status pairs whose step failed with a non-retryable error this process,
	// so the loop does not hammer them every tick (a human acts, then the status changes).
	skip map[string]string
	// busy maps a task with a worker run in flight (max_workers > 1) to its worker slot.
	busy map[string]int
	// waiting remembers gated tasks whose `waiting` line was logged (separate from skip, so a
	// dependency's release is never hidden); "approval:<task>" keys a release waiting for a yes.
	waiting map[string]bool
	wg      sync.WaitGroup
	// reservedWarned is the ENV_ALLOW_RESERVED lines already written this process, keyed by role and
	// upper-cased name (warnReservedEnv), so a long-running daemon says each name once, not every tick.
	reservedWarned map[string]bool
	// diskLogged is when each task's last DISK_LOW line was written (one per task per
	// diskLogEvery); diskRefused marks tasks refused for low disk, so a later claim logs disk_ok once.
	diskLogged  map[string]time.Time
	diskRefused map[string]bool
	// now and rstore are test seams for routine firing: an injected clock and a store wrapper.
	now    func() time.Time
	rstore store.Store
	// worker runs one worker in a task's workspace; nil means the real `efk next` (test seam).
	worker func(t *board.Task, ws string) (map[string]any, error)
	// release is the release verb a verified_pass task runs; nil means the real `efk release` (test seam).
	release VerbFunc
	// seen is the set of EFK merges (ids of executed git.merge_pr effects) this process has
	// observed; only the tick goroutine and the Daemon verb's startup touch it.
	seen map[string]bool
}

// gitMu serializes git commands the daemon runs on the main repo (worktree add/remove/prune,
// status): concurrent ones race on .git/index.lock and .git/worktrees. Never held across a run.
var gitMu sync.Mutex

// gitRun is a var so tests can stub the git runner.
var gitRun = gitRunExec

// gitRunExec runs git through gitExec under gitMu: stdout only for `status`, else stdout and stderr
// combined. name is always "git"; it stays so a stub of gitRun keeps the shape of every call.
func gitRunExec(name string, args ...string) ([]byte, error) {
	gitMu.Lock()
	defer gitMu.Unlock()
	verb := args
	for len(verb) >= 2 && verb[0] == "-C" { // `git -C <dir> status` is still a status
		verb = verb[2:]
	}
	if len(verb) > 0 && verb[0] == "status" {
		return gitOutput(context.Background(), "", args...)
	}
	return gitCombined(context.Background(), "", args...)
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
	d.mu.Lock()
	defer d.mu.Unlock()
	_ = writeJSON(d.out, m)
}

// logGlobal writes a daemon-wide record: step, ts and fields, no task_id.
func (d *daemon) logGlobal(step string, fields map[string]any) {
	m := map[string]any{"ts": time.Now().UTC().Format(time.RFC3339), "step": step}
	for k, v := range fields {
		m[k] = v
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	_ = writeJSON(d.out, m)
}

// sweep reclaims dead-worker claims. A failure is logged and never stops the daemon; cancellation
// is a shutdown, not an error. Nothing is logged when there is nothing to report.
func (d *daemon) sweep(ctx context.Context, opts sweepOpts) {
	killed, expired, err := sweepRunsFn(ctx, filepath.Clean(d.e.dir), opts)
	switch {
	case ctx.Err() != nil && err != nil:
	case err != nil:
		d.logGlobal("sweep", map[string]any{"error": err.Error()})
	case len(killed) > 0 || len(expired) > 0:
		d.logGlobal("sweep", map[string]any{"killed": killed, "expired": expired})
	}
}

// maxWorkers is limits.max_workers from the effective config (operational: the file wins without
// an apply). Anything unreadable falls back to 1, today's behaviour.
func (d *daemon) maxWorkers(file, applied *config.Config) int {
	eff, _, err := config.Effective(file, applied, nil)
	if err != nil || eff.Limits.MaxWorkers < 1 {
		return 1
	}
	return eff.Limits.MaxWorkers
}

// dispatch starts a queued step in a goroutine on the lowest free slot, or reports false when all
// max slots are busy. Completion logs, records skip, then frees the slot under one lock, so the
// next tick never re-dispatches a task whose non-retryable failure is not yet recorded.
func (d *daemon) dispatch(id, skipAs, step string, max int, fn func() (map[string]any, error)) bool {
	d.mu.Lock()
	if len(d.busy) >= max {
		d.mu.Unlock()
		return false
	}
	used := map[int]bool{}
	for _, s := range d.busy {
		used[s] = true
	}
	slot := 1
	for used[slot] {
		slot++
	}
	d.busy[id] = slot
	d.mu.Unlock()
	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		res, err := fn()
		m := map[string]any{}
		for k, v := range res {
			m[k] = v
		}
		m["worker"] = slot
		d.finish(step, id, skipAs, err, m)
		d.mu.Lock()
		delete(d.busy, id)
		d.mu.Unlock()
	}()
	return true
}

func (d *daemon) inFlight() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.busy)
}

// skipKey is the state a failed step is skipped for: the status on one attempt. A retry that
// returns the task to the same status on a new attempt is acted on again.
func skipKey(status string, attempt int) string { return fmt.Sprintf("%s#%d", status, attempt) }

func (d *daemon) skipped(t *board.Task) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	_, inFlight := d.busy[t.TaskID]
	return inFlight || d.skip[t.TaskID] == skipKey(t.Status, t.Attempt)
}

// markSkip records a failed step so the task is not retried every tick. A step that already moved
// the task elsewhere (e.g. release parked it blocked_human) records nothing: the task left the
// state the step failed in, so a later return to it (unblock, retry) must be acted on again.
func (d *daemon) markSkip(t *board.Task) {
	if d.e == nil {
		// no store (unit tests): key on the state the step failed in
	} else if b, err := d.e.store().Board(context.Background()); err == nil {
		if now, ok := b.Tasks[t.TaskID]; ok && (now.Status != t.Status || now.Attempt != t.Attempt) {
			d.mu.Lock()
			delete(d.skip, t.TaskID)
			d.mu.Unlock()
			return
		}
	}
	d.mu.Lock()
	d.skip[t.TaskID] = skipKey(t.Status, t.Attempt)
	d.mu.Unlock()
}

// warnReservedEnv writes the ENV_ALLOW_RESERVED line (the one `efk next` writes) for every reserved
// name a role of the applied config allowlists. worker.Env drops those names at every spawn, but the
// daemon runs `efk next` in process through call, which discards its stderr, so a daemon-run factory
// would never hear of it (owner decision D-1: one warning line per name). It goes to errw, once per
// role and upper-cased name per daemon process: the first tick that loads the applied config says
// it, later ticks and worker runs stay quiet, and a restarted daemon says it again. Roles go in id
// order. The lock guards the dedupe set and keeps each line whole.
func (d *daemon) warnReservedEnv(applied *config.Config) {
	if d.errw == nil {
		return
	}
	ids := make([]string, 0, len(applied.Roles))
	for id := range applied.Roles {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.reservedWarned == nil {
		d.reservedWarned = map[string]bool{}
	}
	for _, id := range ids {
		warnReservedEnv(d.errw, id, applied.Roles[id].EnvAllow, d.reservedWarned)
	}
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
	// Value copy of the in-flight task ids, taken before any store mutation: a claim of ours whose
	// group died before settlement ran is not an orphan.
	d.mu.Lock()
	inflight := make(map[string]bool, len(d.busy))
	for id := range d.busy {
		inflight[id] = true
	}
	d.mu.Unlock()
	d.sweep(ctx, sweepOpts{SkipTask: func(id string) bool { return inflight[id] }})
	b, err := d.e.store().Board(ctx)
	if err != nil {
		return err
	}
	installGitPin(b)
	file, applied, _, err := d.e.load(ctx)
	if err != nil {
		return err
	}
	if applied == nil {
		return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
	}
	d.warnReservedEnv(applied)
	// The harness and model a claim records come from the effective config (model is operational:
	// the applied baseline does not carry it), so the cooldown key is read from the same place.
	claimRoles := applied.Roles
	if ov, oerr := config.ParseOverrides(d.e.sets, os.Environ(), file); oerr == nil {
		if eff, _, eerr := config.Effective(file, applied, ov); eerr == nil {
			claimRoles = eff.Roles
		}
	}
	max := d.maxWorkers(file, applied)
	if err := d.fireRoutines(ctx, applied); err != nil {
		return err
	}
	if err := d.reconcileCascade(ctx); err != nil {
		return err
	}
	if b, err = d.e.store().Board(ctx); err != nil {
		return err
	}
	if err := d.syncNewMerges(ctx, b); err != nil { // merges released outside this daemon
		return err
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
		if d.skipped(t) {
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
			if w := unmetDeps(b, t); len(w) > 0 {
				d.mu.Lock()
				first := !d.waiting[id]
				d.waiting[id] = true
				d.mu.Unlock()
				if first {
					d.log("waiting", id, nil, map[string]any{"waiting_on": w})
				}
				continue
			}
			if d.cooling(b, claimRoles[t.Role]) { // the role's harness/provider is rate limited: leave the task queued
				continue
			}
			step = "produce"
			folder := applied.Folder()
			run := func() (map[string]any, error) { return d.produce(t, folder) }
			if r.Stage == "PLAN" || r.Stage == "PLAN_REVIEW" {
				step = "plan"
				run = func() (map[string]any, error) { return d.plan(t, folder) }
			}
			if max > 1 || d.inFlight() > 0 { // a lowered limit waits for in-flight runs to drain
				d.dispatch(id, skipKey(t.Status, t.Attempt), step, max, run)
				continue
			}
			res, err = run()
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
			if applied.Folder() {
				d.holdOutput(t) // a folder factory never releases: the output waits for the human
				continue
			}
			if d.waitApproval(b, applied, id) != "" {
				continue // waits for the human's yes: no release, no GitHub call
			}
			step = "release"
			res, err = d.call(d.releaseVerb(), id)
			if isApprovalRequired(err) {
				// The release proposed what now waits for a yes: logged once as waiting, never as a
				// failed release and never skipped, so the first tick after the approval releases it.
				if nb, berr := d.e.store().Board(ctx); berr == nil && d.waitApproval(nb, applied, id) != "" {
					continue
				}
			}
		default:
			continue
		}
		d.finish(step, id, "", err, res)
		if err != nil && !isChecksPending(err) && !isDiskLow(err) && !isReceiptWriteFailed(err) {
			d.markSkip(t)
		}
		if step == "release" { // right after the release, whatever it returned: no later start sees the pre-merge HEAD
			if err := d.syncAfterRelease(ctx, id); err != nil {
				return err
			}
		}
	}
	if !applied.Folder() {
		d.reclaimWorktrees(ctx)
	}
	return nil
}

// cooling reports whether the harness/provider of role r is inside a rate-limit cooldown at the
// daemon's clock (board.HarnessCooldowns[CooldownKey] and now < Until). A task of such a role is
// not claimed; the other keys keep running. The first call per cooldown window logs one `waiting`
// line (waiting_on cooldown:<key>, with until), however many tasks wait. A role with no harness
// (a command role) never cools. Manual `efk next` does not call this: it bypasses cooldowns.
func (d *daemon) cooling(b board.Board, r config.Role) bool {
	if r.Harness == "" {
		return false
	}
	key := board.CooldownKey(r.Harness, r.Model)
	cd, ok := b.HarnessCooldowns[key]
	if !ok || !d.clock().Before(cd.Until) {
		return false
	}
	wk := "cooldown:" + key + "@" + cd.Until.UTC().Format(time.RFC3339)
	d.mu.Lock()
	if d.waiting == nil {
		d.waiting = map[string]bool{}
	}
	first := !d.waiting[wk]
	d.waiting[wk] = true
	d.mu.Unlock()
	if first {
		d.logGlobal("waiting", map[string]any{"waiting_on": []string{"cooldown:" + key}, "until": cd.Until.UTC().Format(time.RFC3339), "reason": cd.Reason})
	}
	return true
}

// diskLogEvery bounds DISK_LOW log lines per task while the disk stays low.
const diskLogEvery = 10 * time.Minute

// finish logs a step's outcome and records skip. DISK_LOW is transient: never skipped (retried
// next tick), logged at most once per task per diskLogEvery; the first success after a refusal
// logs one disk_ok. RECEIPT_WRITE_FAILED is transient too: logged once per task until a verify
// succeeds. Callers hold no lock.
func (d *daemon) finish(step, id, skipAs string, err error, res map[string]any) {
	if isDiskLow(err) {
		d.mu.Lock()
		last, seen := d.diskLogged[id]
		quiet := seen && d.clock().Sub(last) < diskLogEvery
		if !quiet {
			if d.diskLogged == nil {
				d.diskLogged, d.diskRefused = map[string]time.Time{}, map[string]bool{}
			}
			d.diskLogged[id] = d.clock()
		}
		if d.diskRefused == nil {
			d.diskRefused = map[string]bool{}
		}
		d.diskRefused[id] = true
		d.mu.Unlock()
		if !quiet {
			d.log(step, id, err, res)
		}
		return
	}
	if isReceiptWriteFailed(err) {
		// Transient like DISK_LOW: verify recorded no verdict, the task stays submitted and the
		// next tick verifies again. One line per task until a verify succeeds (this process).
		d.mu.Lock()
		if d.waiting == nil {
			d.waiting = map[string]bool{}
		}
		first := !d.waiting["receipt:"+id]
		d.waiting["receipt:"+id] = true
		d.mu.Unlock()
		if first {
			d.log(step, id, err, res)
		}
		return
	}
	d.log(step, id, err, res)
	d.mu.Lock()
	if err == nil && step == "verify" {
		delete(d.waiting, "receipt:"+id) // a later receipt failure is logged again
	}
	recovered := err == nil && d.diskRefused[id]
	if recovered {
		delete(d.diskRefused, id)
		delete(d.diskLogged, id)
	}
	if err != nil && !isChecksPending(err) && skipAs != "" { // "" = the caller records the skip (markSkip)
		d.skip[id] = skipAs
	}
	d.mu.Unlock()
	if recovered {
		d.log("disk_ok", id, nil, nil)
	}
}

func isDiskLow(err error) bool {
	var e *efkerr.Error
	return errors.As(err, &e) && e.Code == "DISK_LOW"
}

// isReceiptWriteFailed: verify could not store its gate receipt and recorded no verdict; retried next tick.
func isReceiptWriteFailed(err error) bool {
	var e *efkerr.Error
	return errors.As(err, &e) && e.Code == "RECEIPT_WRITE_FAILED"
}

// produce gives the task its own worktree on branch efk/<task> (reused across attempts) and runs
// one worker there.
func (d *daemon) produce(t *board.Task, folder bool) (map[string]any, error) {
	if folder {
		return d.produceFolder(t)
	}
	root, err := filepath.Abs(".")
	if err != nil {
		return nil, err
	}
	ws := filepath.Join(root, ".worktrees", t.TaskID)
	if _, err := os.Stat(ws); errors.Is(err, os.ErrNotExist) {
		_, applied, _, err := d.e.load(context.Background())
		if err != nil {
			return nil, err
		}
		if applied == nil {
			return nil, efkerr.New("CONFIG_NOT_APPLIED", "no applied config")
		}
		// worktree.setup runs under the credential mask like every worker and gate process.
		var prefix []string
		if applied.Worktree.Setup != "" && applied.MaskCredentials() {
			if prefix, err = worker.MaskPrefix(maskOptsFor(context.Background(), false, root)); err != nil {
				return nil, err
			}
		}
		start := "HEAD"
		if len(t.DependsOn) > 0 {
			// A dependent builds on merged code: origin/<the base its dependencies merged into>.
			base, err := d.dependentBase(t)
			if err != nil {
				return nil, err
			}
			if b, err := gitRun("git", "fetch", "origin", base); err != nil {
				return nil, efkerr.New("FETCH_FAILED", fmt.Sprintf("git fetch origin %s: %v: %s", base, err, bytes.TrimSpace(b)))
			}
			start = "origin/" + base
		}
		if b, err := gitRun("git", "worktree", "add", "-q", "-B", "efk/"+t.TaskID, ws, start); err != nil {
			return nil, efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("git worktree add %s: %v: %s", ws, err, bytes.TrimSpace(b)))
		}
		if err := d.hydrateNew(t, root, ws, applied, prefix); err != nil {
			return nil, err
		}
	} else if err := d.checkHydrationLeftover(t, ws); err != nil {
		return nil, err
	} else if err := d.syncRetryBase(t, ws); err != nil {
		return nil, err
	}
	if d.worker != nil {
		return d.worker(t, ws)
	}
	return d.call(Next(d.reg), "--role", t.Role, "--task", t.TaskID, "--workspace", ws, "--settle", "--timeout", d.timeout.String())
}

// produceFolder runs a folder factory's PRODUCE worker in the task's run folder, without git: a
// new outputs/<workflow>/<UTC stamp>-<task>/, or on a retry the one the last attempt used. A new
// run folder that no claim took (the claim was refused, e.g. DISK_LOW, retried every tick) is
// removed again while it is still empty.
func (d *daemon) produceFolder(t *board.Task) (map[string]any, error) {
	root, err := folderRoot(d.e.dir)
	if err != nil {
		return nil, err
	}
	ws, reused, err := runFolder(root, t, d.clock())
	if err != nil {
		return nil, err
	}
	var res map[string]any
	if d.worker != nil {
		res, err = d.worker(t, ws)
	} else {
		res, err = d.call(Next(d.reg), "--role", t.Role, "--task", t.TaskID, "--workspace", ws, "--settle", "--timeout", d.timeout.String())
	}
	if !reused {
		if b, berr := d.e.store().Board(context.Background()); berr == nil && (b.Tasks[t.TaskID] == nil || b.Tasks[t.TaskID].Workspace != ws) {
			_ = os.Remove(ws) // removes only an empty folder
		}
	}
	return res, err
}

// plan runs a PLAN-stage worker outside the factory (removed after), so a planner harness never
// runs in the human's files: a code factory gives it a throwaway detached worktree, a folder
// factory an empty temp folder. If the main checkout's `git status --porcelain` (folder: the
// factory folder's fingerprint, outside outputs/ and .factory/) changes across the run anyway,
// the run fails verification with PLAN_TOUCHED_REPO.
func (d *daemon) plan(t *board.Task, folder bool) (map[string]any, error) {
	snapshot, touched := porcelain, "the planner or plan reviewer changed the main checkout (git status --porcelain differs)"
	if folder {
		root, err := folderRoot(d.e.dir)
		if err != nil {
			return nil, err
		}
		snapshot = func() (string, error) { return folderFingerprint(root, d.e.dir) }
		touched = "the planner or plan reviewer changed the factory folder " + root + " (a file outside outputs/ and .factory/ was added, removed or edited)"
	}
	before, err := snapshot()
	if err != nil {
		if folder {
			return nil, err
		}
		return nil, efkerr.New("WORKSPACE_FAILED", "git status: "+err.Error())
	}
	parent, err := os.MkdirTemp("", "efk-plan-")
	if err != nil {
		return nil, err
	}
	ws := filepath.Join(parent, t.TaskID)
	if folder {
		defer func() { _ = os.RemoveAll(parent) }()
		if err := os.Mkdir(ws, 0o700); err != nil {
			return nil, err
		}
	} else {
		defer func() {
			_, _ = gitRun("git", "worktree", "remove", "--force", ws)
			_ = os.RemoveAll(parent)
			_, _ = gitRun("git", "worktree", "prune")
		}()
		if b, err := gitRun("git", "worktree", "add", "-q", "--detach", ws, "HEAD"); err != nil {
			return nil, efkerr.New("WORKSPACE_FAILED", fmt.Sprintf("git worktree add %s: %v: %s", ws, err, bytes.TrimSpace(b)))
		}
	}
	// The rescues run inside Next after the worker exits and before settle, so a file the worker
	// left in its workspace is in place when settle decides NO_RESULT.
	rescue := func(root, runID string) {
		rescueWorkspaceReview(root, filepath.Clean(d.e.dir), runID)
		rescueWorkspaceResult(root, filepath.Clean(d.e.dir), runID)
	}
	res, err := d.call(nextWithHook(d.reg, rescue), "--role", t.Role, "--task", t.TaskID, "--workspace", ws, "--settle", "--timeout", d.timeout.String())
	after, perr := snapshot()
	if perr == nil && after == before {
		return res, err
	}
	b, berr := d.e.store().Board(context.Background())
	if berr != nil {
		return res, berr
	}
	if cur := b.Tasks[t.TaskID]; cur != nil && cur.Status == board.StatusSubmitted {
		return failPlan(d.e, cur, "PLAN_TOUCHED_REPO", touched)
	}
	return res, efkerr.New("PLAN_TOUCHED_REPO", touched)
}

// rescueWorkspaceReview copies <ws>/.factory/artifacts/<run>/review.json to the run's real
// artifacts dir when the reviewer re-rooted the absolute path under its workspace (a hermes
// reviewer did exactly that). The workspace is deleted right after the run, so without this the
// review is lost and ingest reports PLAN_REVIEW_MISSING. A review already at the canonical path wins.
func rescueWorkspaceReview(ws, factoryDir, runID string) {
	// runID becomes a path element on both sides: refuse anything that is not one plain name.
	if runID == "" || runID != filepath.Base(runID) || runID == "." || runID == ".." {
		return
	}
	dst := filepath.Join(factoryDir, "artifacts", runID, "review.json")
	if _, err := os.Lstat(dst); err == nil {
		return
	}
	// The reviewer controls the workspace: never follow a symlink (file or any parent dir) out of it.
	b, err := readConfined(ws, ".factory/artifacts/"+runID+"/review.json", maxRescuedReview)
	if err != nil {
		return
	}
	writeExcl(dst, b)
}

// rescueWorkspaceResult copies <ws>/result.json (exact name, workspace root only) to the run's
// canonical result.json when the worker wrote it in its cwd; the workspace is deleted after the
// run. A result already at the canonical path wins.
func rescueWorkspaceResult(ws, factoryDir, runID string) {
	if runID == "" || runID != filepath.Base(runID) || runID == "." || runID == ".." {
		return
	}
	dst := filepath.Join(factoryDir, "runs", runID, "result.json")
	if _, err := os.Lstat(dst); err == nil {
		return
	}
	b, err := readConfined(ws, "result.json", maxRescuedReview)
	if err != nil {
		return
	}
	writeExcl(dst, b)
}

// writeExcl creates dst (0600, never overwriting) with b; a failed write leaves no file.
func writeExcl(dst string, b []byte) {
	if os.MkdirAll(filepath.Dir(dst), 0o700) != nil {
		return
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return
	}
	_, werr := out.Write(b)
	if cerr := out.Close(); werr != nil || cerr != nil {
		_ = os.Remove(dst)
	}
}

// maxRescuedReview caps a rescued review.json; a real review is a few KB.
const maxRescuedReview = 1 << 20

func porcelain() (string, error) {
	b, err := gitRun("git", "status", "--porcelain")
	return string(b), err
}

// isChecksPending: CI still running (or a fetch that failed) is a wait; the task is retried on a later tick.
func isChecksPending(err error) bool {
	var e *efkerr.Error
	return errors.As(err, &e) && (e.Code == "CHECKS_PENDING" || e.Code == "FETCH_FAILED")
}

func isApprovalRequired(err error) bool {
	var e *efkerr.Error
	return errors.As(err, &e) && e.Code == "APPROVAL_REQUIRED"
}

// releaseVerb is the verb a verified_pass task runs: `efk release` unless a test swapped it.
func (d *daemon) releaseVerb() VerbFunc {
	if d.release != nil {
		return d.release
	}
	return Release(d.reg, d.checks...)
}

// waitApproval returns the id of the effect release would act on next for task id when that
// effect waits for a yes (effect.NeedsYesNow under the applied floors), else "". That effect is
// the task's current merge, or, before the merge is proposed, the current gh.pr_create (release
// opens the PR first). Both are found by the ids release assigns: gh.pr_create effects carry no
// task id, and an older attempt's leftover effect is never executed. The first find per task per
// daemon process logs `waiting` with waiting_on effect:<id>. Board and blob reads only: no GitHub
// call. An unreadable params blob fails closed (waits).
func (d *daemon) waitApproval(b board.Board, applied *config.Config, id string) string {
	t := b.Tasks[id]
	if t == nil {
		return ""
	}
	eid := releaseEffectID(b, "merge", t)
	if b.Effects[eid] == nil {
		eid = releaseEffectID(b, "pr", t)
	}
	ef := b.Effects[eid]
	if ef == nil || !effect.NeedsYesNow(*ef, d.reg, d.e.blobs(), b, policyFor(applied)) {
		return ""
	}
	d.mu.Lock()
	if d.waiting == nil {
		d.waiting = map[string]bool{}
	}
	first := !d.waiting["approval:"+id]
	d.waiting["approval:"+id] = true
	d.mu.Unlock()
	if first {
		d.log("waiting", id, nil, map[string]any{"waiting_on": []string{"effect:" + eid}})
	}
	return eid
}

// holdOutput logs, once per task attempt and process, that a folder factory's verified output is
// held: it stays in its run folder for the human (efk approve or efk reject output:<task>), and the
// daemon never releases it (no push, no PR, no merge, no skip mark). A rejected output that passes
// verify again is a new attempt, so its hold is logged again.
func (d *daemon) holdOutput(t *board.Task) {
	key := fmt.Sprintf("held:%s:%d", t.TaskID, t.Attempt)
	d.mu.Lock()
	if d.waiting == nil {
		d.waiting = map[string]bool{}
	}
	first := !d.waiting[key]
	d.waiting[key] = true
	d.mu.Unlock()
	if first {
		d.log("held", t.TaskID, nil, map[string]any{"workspace": t.Workspace, "verified_sha": t.VerifiedSHA, "attempt": t.Attempt})
	}
}

// dependentBase is the base branch t builds on (see dependencyBase). A task that can never be
// built (no applied base branches, unknown or mismatched dependency bases) is moved to
// blocked_human here, before any fetch or worktree.
func (d *daemon) dependentBase(t *board.Task) (string, error) {
	ctx := context.Background()
	_, applied, _, err := d.e.load(ctx)
	if err != nil || applied == nil {
		return "", efkerr.New("CONFIG_NOT_APPLIED", "no applied config")
	}
	bases := applied.SDLC.BaseBranches
	if len(bases) == 0 {
		return "", blockQueued(d.e, t.TaskID, "BASE_NOT_ALLOWED", "sdlc.base_branches is empty; set it in efk.yaml and `efk apply`, then efk unblock "+t.TaskID)
	}
	b, err := d.e.store().Board(ctx)
	if err != nil {
		return "", err
	}
	base, err := dependencyBase(b, t, bases)
	if err != nil {
		var ee *efkerr.Error
		if errors.As(err, &ee) {
			return "", blockQueued(d.e, t.TaskID, ee.Code, ee.Message)
		}
		return "", err
	}
	return base, nil
}

// reconcileCascade moves any queued task with a cancelled dependency to blocked_human: a crash
// between task_cancelled and its cascade cannot strand the dependent. Idempotent.
func (d *daemon) reconcileCascade(ctx context.Context) error {
	s := d.e.store()
	defer func() { _ = s.Close(ctx) }()
	return s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error { return blockDependents(tx, "") })
}

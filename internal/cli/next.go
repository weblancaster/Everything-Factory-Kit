package cli

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// nextFreeMB is the free-space probe (a test seam).
var nextFreeMB = worker.FreeMB

// Next implements the minimal M4b `efk next --role R`: claim the oldest queued task of that role
// (recording the config record + worker token sha on `claimed`), write its capsule, and run the
// role's harness (or command) once. Submit/verify and the full work loop are M5.
func Next(reg *effect.Registry) VerbFunc { return nextWithHook(reg, nil) }

// nextWithHook is Next with afterRun, called with the workspace and run id after the worker
// exits and before settle (nil = none). The daemon's plan runs rescue workspace files with it.
func nextWithHook(reg *effect.Registry, afterRun func(root, runID string)) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("next", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		role := fs.String("role", "", "role to claim work for")
		timeout := fs.Duration("timeout", 30*time.Minute, "worker wall clock")
		only := fs.String("task", "", "claim this queued task (default: the oldest queued for the role)")
		wsFlag := fs.String("workspace", "", "worker workspace (default: the current directory)")
		settle := fs.Bool("settle", false, "after the worker exits: submit its result.json, or requeue once then block the task (NO_RESULT)")
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 || *role == "" {
			return efkerr.New("USAGE", "efk next --role R [--task T] [--workspace W] [--dir D] [--config F] [--set k=v] [--timeout 30m]")
		}
		// SIGINT/SIGTERM/SIGHUP cancel ctx, which makes worker.Run SIGTERM→SIGKILL the group: the
		// worker (holding EFK_WORKER_TOKEN) never outlives efk next (review #298-2). SIGKILL of efk
		// still orphans it; the pgid is recorded in runs/<id>/pgid for a later sweep.
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		defer stop()
		file, applied, appliedSHA, err := e.load(ctx)
		if err != nil {
			return err
		}
		ov, err := config.ParseOverrides(e.sets, os.Environ(), file)
		if err != nil {
			return err
		}
		printOverrides(errw, ov)
		warnPending(errw, file, applied)
		eff, _, err := config.Effective(file, applied, ov)
		if err != nil {
			return err
		}
		r, ok := eff.Roles[*role]
		if !ok {
			return efkerr.New("ROLE_NOT_FOUND", fmt.Sprintf("no role %q in the effective config", *role))
		}
		if (r.Harness == "") == (r.Command == "") {
			return efkerr.New("WORKER_NO_COMMAND", fmt.Sprintf("roles.%s needs exactly one of harness or command (applied)", *role))
		}
		if r.Harness != "" {
			// Harness CLIs need PATH to be found and HOME to find their login (review #298-5).
			for _, need := range []string{"PATH", "HOME"} {
				if !slices.Contains(r.EnvAllow, need) {
					return efkerr.New("WORKER_ENV_MISSING", fmt.Sprintf("roles.%s.env_allow must include %s for harness %s", *role, need, r.Harness))
				}
			}
		}
		if min := int64(eff.Limits.MinFreeDiskMB); min > 0 {
			if free := nextFreeMB(e.dir); free >= 0 && free < min {
				return efkerr.New("DISK_LOW", fmt.Sprintf("%d MB free under %s, limits.min_free_disk_mb is %d", free, e.dir, min))
			}
		}
		// sandbox.mask_credentials: no claim unless the worker can run masked (SANDBOX_UNAVAILABLE).
		if *wsFlag == "" {
			*wsFlag = "."
		}
		root, err := filepath.Abs(*wsFlag)
		if err != nil {
			return err
		}
		dir, _ := filepath.Abs(e.dir)
		// A folder factory's PRODUCE task runs only in its own run folder (the daemon makes it).
		folder, froot := applied.Folder(), filepath.Dir(dir)
		produce := r.Stage == "" || r.Stage == "PRODUCE"
		var fold *worker.CapsuleFolder
		tok, tokSHA, err := worker.MintToken()
		if err != nil {
			return err
		}
		var task *board.Task
		var kitIDs []string
		var desc, roleBody, syncBase string
		runID := newRunID()
		runDir, artDir := filepath.Join(dir, "runs", runID), filepath.Join(dir, "artifacts", runID)
		// Nothing is claimed unless the kernel socket can be served (SOCK_PATH_TOO_LONG) and the
		// worker can run masked (SANDBOX_UNAVAILABLE). The socket dir is removed when next exits.
		rpc, err := worker.StartRPC(tokSHA, kernelHandlers(&cfgEnv{reg: e.reg, dir: dir}, tok, r))
		if err != nil {
			return err
		}
		defer func() { _ = rpc.Close() }()
		var prefix []string
		if eff.MaskCredentials() {
			// Under the mask .factory is read-only except this run's own directories, which must
			// exist to be bound; they are removed again when nothing is claimed.
			for _, d := range []string{runDir, artDir} {
				if err := os.MkdirAll(d, 0o700); err != nil {
					return err
				}
			}
			defer func() {
				if task == nil {
					_ = os.Remove(artDir)
					_ = os.Remove(runDir)
				}
			}()
			opts := maskOptsFor(ctx, applied.Folder(), root)
			opts.FactoryDir, opts.RunDir, opts.ArtifactsDir = dir, runDir, artDir
			if prefix, err = worker.MaskPrefix(opts); err != nil {
				return err
			}
		}
		s := e.store()
		pinGit(ctx, s)
		// Probe the harness CLI version BEFORE Mutate: the board lock is never held across the
		// up-to-5s exec. Skipped when nothing is queued so an idle daemon poll execs nothing.
		var harnessVersion string
		if r.Harness != "" {
			if peek, perr := s.Board(ctx); perr != nil || *only != "" || oldestQueued(peek, *role) != nil {
				harnessVersion = harnessVersionProbe(ctx, r.Harness, workerPath(r.EnvAllow))
			}
		}
		err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
			task = oldestQueued(tx.Board, *role)
			if *only != "" {
				task = nil
				if t := tx.Board.Tasks[*only]; t != nil && t.Status == board.StatusQueued && t.Role == *role {
					if w := unmetDeps(tx.Board, t); len(w) > 0 {
						return efkerr.New("DEPENDENCY_PENDING", fmt.Sprintf("task %s waits for %s to be released", t.TaskID, strings.Join(w, ", ")))
					}
					c := *t
					task = &c
				}
			}
			if task == nil {
				return nil
			}
			if folder && produce {
				if !isRunFolder(froot, task, root) {
					return efkerr.New("RUN_FOLDER_INVALID", fmt.Sprintf("--workspace %s is not a run folder of task %s (%s/<UTC time>-%s/); `efk daemon` makes it",
						root, task.TaskID, filepath.Join(froot, folderOutputs, taskWorkflow(task)), task.TaskID))
				}
				fold = &worker.CapsuleFolder{Root: froot, Reused: task.Workspace == root}
			}
			d, err := config.ClaimFields(eff, appliedSHA, ov, *role, e.blobs())
			if err != nil {
				return err
			}
			desc = taskDescription(tx.Board, e.blobs(), task)
			if task.Stage == "PLAN_REVIEW" {
				desc = reviewCapsuleText(tx.Board, e.blobs(), task, filepath.Join(artDir, "review.json"), dir)
			} else {
				desc += planContextSection(tx.Board, e.blobs(), task)
			}
			if produce && !folder {
				syncBase = taskBaseBranch(tx.Board, applied, task)
			}
			kitIDs = installedKit(tx.Board)
			roleBody = liveRoleBody(tx.Board, e.blobs(), *role)
			d.TaskID, d.RunID, d.WorkerTokenSHA256, d.Workspace = task.TaskID, runID, tokSHA, root
			d.HarnessVersion = harnessVersion
			_, err = tx.Emit("claimed", d)
			return err
		})
		_ = s.Close(ctx)
		if err != nil {
			return err
		}
		if task == nil {
			return writeJSON(out, map[string]any{"claimed": nil})
		}
		desc = conflictPreamble(ctx, root, syncBase, errw) + desc
		if r.Stage != "PLAN_REVIEW" { // answered worker questions: "## Conversation with the human"
			cs := e.store()
			if ex, err := taskConversation(ctx, cs, e.blobs(), task.TaskID); err == nil {
				desc += worker.ConversationSection(ex, worker.NewNonce())
			}
			_ = cs.Close(ctx)
		}
		var prior *worker.PriorAttempt // a retry is told what the run before it left (Previous attempt)
		if (r.Stage == "" || r.Stage == "PRODUCE") && task.Attempt >= 1 {
			prior = e.priorAttempt(ctx, task, runID)
		}
		var checks []string // the gates EFK runs after submit, listed in PRODUCE capsules
		if r.Stage == "" || r.Stage == "PRODUCE" {
			checks = gateChecks(eff)
		}
		warnReservedEnv(errw, *role, r.EnvAllow, map[string]bool{})
		res, err := spawn(ctx, e, r, task, desc, roleBody, checks, prior, fold, prefix, kitIDs, runID, runDir, artDir, root, tok, rpc.Sock, *timeout, eff.Limits.StallTimeout())
		if err != nil {
			// The task is claimed: a run that could not be confined is blocked here, never left
			// claimed for the sweep to report as WORKER_GONE.
			if ee, ok := cgroupUnavailable(err); ok {
				bs := e.store()
				berr := blockClaimed(context.Background(), bs, task.TaskID, runID, "CGROUP_UNAVAILABLE",
					ee.Message+"; fix the cgroup setup (efk diagnostics) or remove limits.worker_memory_max, then efk unblock "+task.TaskID)
				_ = bs.Close(context.Background())
				if berr != nil {
					return berr
				}
			}
			return err
		}
		// The worker process has exited: read its usage once (usage.json / result.json).
		us := e.store()
		captureUsage(context.Background(), us, runDir, task.TaskID, runID, errw)
		_ = us.Close(context.Background())
		if afterRun != nil {
			afterRun(root, runID)
		}
		status := ""
		if *settle {
			status = settleRun(e.dir, task.TaskID, runID, tok, res)
		}
		return writeJSON(out, map[string]any{"run_id": runID, "task_id": task.TaskID, "code": res.Code, "timed_out": res.TimedOut, "status": status})
	}
}

// settleRun closes a finished run that is still claimed: a result.json the worker wrote but did
// not submit is submitted for it; a PLAN_REVIEW run that wrote a review.json but no result.json
// gets a synthesized one and is submitted the same way; a result.json misplaced in the run's own
// artifacts dirs is recovered first. No result at all requeues the task once (NO_RESULT) and
// blocks it for a human the second time, instead of looping the same failing worker. A run that
// exited non-zero with no result and a rate-limit signature at the end of its worker.log is a
// throttle, not a failure (settleThrottle). Returns the task status afterwards.
func settleRun(dir, taskID, runID, tok string, res worker.Result) string {
	ctx := context.Background()
	s := store.Open(filepath.Clean(dir), store.Options{})
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil || b.Tasks[taskID] == nil {
		return ""
	}
	if t := b.Tasks[taskID]; t.Status == board.StatusClaimed && t.RunID == runID && res.OOM {
		// Killed for memory: blocked (not requeued, no attempt spent) whatever it left behind; a
		// human raises limits.worker_memory_max or reshapes the task, then unblocks it.
		_ = blockClaimed(ctx, s, taskID, runID, "WORKER_OOM", workerOOMMessage(taskID))
	} else if t.Status == board.StatusClaimed && t.RunID == runID {
		resPath := filepath.Join(filepath.Clean(dir), "runs", runID, "result.json")
		if _, err := os.Lstat(resPath); err != nil {
			recoverMisplacedResult(filepath.Clean(dir), runID, taskID, resPath)
		}
		if _, err := os.Stat(resPath); err != nil && t.Stage == "PLAN_REVIEW" {
			synthesizeReviewResult(dir, runID, taskID, resPath)
		}
		if _, err := os.Stat(resPath); err == nil {
			_ = submitAs(dir, tok, io.Discard)
		} else {
			_ = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
				t := tx.Board.Tasks[taskID]
				if t == nil || t.Status != board.StatusClaimed || t.RunID != runID {
					return nil
				}
				ref := eventlog.TaskRef{TaskID: taskID, RunID: runID}
				if !res.Stopped {
					if th, ok := runThrottle(filepath.Clean(dir), t, runID, res); ok {
						return settleThrottle(tx, t, ref, th, settleNow())
					}
				}
				// One automatic retry per lineage (reset by task_queued / unblocked), separate from
				// retries.max_attempts; the second NO_RESULT blocks for a human.
				// A stall (WORKER_STALLED) draws on the same single retry.
				code, what := "NO_RESULT", "the worker exited without a result"
				if res.Stalled {
					code, what = "WORKER_STALLED", "the worker was killed after a silent stall"
				}
				if t.NoResultCount == 0 {
					_, err := tx.Emit("requeued", eventlog.RunData{TaskRef: ref, ErrorCode: code,
						Message: what + "; retried automatically once"})
					return err
				}
				_, err := tx.Emit("blocked", eventlog.RunData{TaskRef: ref, ErrorCode: code,
					Message: what + " again after the automatic retry; efk unblock " + taskID + " to run it again"})
				return err
			})
		}
	}
	if b, err = s.Board(ctx); err != nil {
		return ""
	}
	return b.Tasks[taskID].Status
}

// synthesizeReviewResult writes the summary-only result.json of a review run whose reviewer wrote
// a review.json (found as ingest finds it) but no result.json; ingest still validates the review.
func synthesizeReviewResult(dir, runID, taskID, resPath string) {
	raw, found, _ := locateReview(filepath.Clean(dir), runID, taskID)
	if found == "" {
		return
	}
	var r struct {
		Verdict string `json:"verdict"`
	}
	_ = json.Unmarshal(raw, &r)
	if r.Verdict == "" {
		r.Verdict = "review"
	}
	b, _ := json.Marshal(map[string]string{"summary": r.Verdict + " (result.json synthesized by efk)"})
	_ = os.WriteFile(resPath, b, 0o600)
}

// recoverMisplacedResult copies the first result.json found (confined: no symlinks, regular,
// <= maxRescuedReview) in runs/<run>/artifacts/ or runs/<run>/artifacts/<task>/ to resPath.
func recoverMisplacedResult(dir, runID, taskID, resPath string) {
	if runID != filepath.Base(runID) || taskID != filepath.Base(taskID) || taskID == "" || taskID == "." || taskID == ".." {
		return
	}
	for _, rel := range []string{"artifacts/result.json", "artifacts/" + taskID + "/result.json"} {
		if b, err := readConfined(filepath.Join(dir, "runs", runID), rel, maxRescuedReview); err == nil {
			writeExcl(resPath, b)
			return
		}
	}
}

func oldestQueued(b board.Board, role string) *board.Task {
	var ids []string
	for id, t := range b.Tasks {
		if t.Status == board.StatusQueued && t.Role == role && len(unmetDeps(b, t)) == 0 {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	sort.Strings(ids)
	t := *b.Tasks[ids[0]]
	return &t
}

func newRunID() string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return "r-" + time.Now().UTC().Format("20060102T150405") + "-" + hex.EncodeToString(b)
}

// warnReservedEnv prints one ENV_ALLOW_RESERVED line per reserved name (letter case ignored) in
// the role's applied env_allow, which worker.Env drops. A factory applied by an older efk may still
// list them; only apply, config check and config set refuse them (owner decision D-1). seen holds
// "<role>\x00<UPPER-CASED NAME>" for each name already printed and gains each name printed here, so a
// caller that outlives one call (the daemon, once per process) says every name once. It is the one
// place the line's text lives: `efk next` and the daemon both print it through here.
func warnReservedEnv(errw io.Writer, role string, allow []string, seen map[string]bool) {
	for _, n := range allow {
		why := config.ReservedEnvReason(n)
		key := role + "\x00" + strings.ToUpper(n)
		if why == "" || seen[key] {
			continue
		}
		seen[key] = true
		_, _ = fmt.Fprintf(errw, "ENV_ALLOW_RESERVED: roles.%s.env_allow: %s not passed to the worker (%s); make sure efk.yaml no longer lists it, then run efk apply\n", role, n, why)
	}
}

// spawn writes the capsule and runs the role's harness (argv, no shell) or command (sh -c,
// interpolated) with the allowlisted env plus EFK_RUN_ID / EFK_RUN_DIR / EFK_WORKER_TOKEN. A
// non-nil prefix (worker.MaskPrefix) wraps the process. A non-nil folder is a folder factory's
// run: root is its run folder, and no git is run (no branch).
func spawn(ctx context.Context, e *cfgEnv, r config.Role, t *board.Task, desc, roleBody string, checks []string, prior *worker.PriorAttempt, folder *worker.CapsuleFolder, prefix, kitIDs []string, runID, runDir, artDir, root, tok, kernelSock string, timeout, stall time.Duration, efkDir ...string) (worker.Result, error) {
	factory := e.absDir()
	if len(efkDir) == 1 {
		factory = efkDir[0] // shadow runs: a throwaway EFK_DIR, so `efk` inside reaches no real board
	}
	for _, d := range []string{runDir, artDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return worker.Result{}, err
		}
	}
	capsulePath := filepath.Join(runDir, "capsule.md")
	if desc == "" {
		desc = "Task " + t.TaskID + "."
	}
	branch := ""
	if folder == nil {
		branch = branchFor(r, root)
	}
	var history, historyNonce string
	if r.Stage == "PLAN" && len(efkDir) == 0 { // planners only; shadow runs have a throwaway board
		if history = e.plannerHistoryFor(ctx); history != "" {
			historyNonce = worker.NewNonce()
		}
	}
	body, err := worker.Capsule{TaskID: t.TaskID, Attempt: t.Attempt + 1, Description: desc, Role: t.Role, RoleBody: roleBody,
		Workspace: root, ArtifactsDir: artDir, ResultPath: filepath.Join(runDir, "result.json"),
		Branch: branch, Review: r.Stage == "PLAN_REVIEW", Skills: installedSkills(e, kitIDs, r.Stage, runDir),
		Intent: intentFor(r.Stage, e.absDir()), Checks: checks, Prior: prior, Folder: folder, History: history, HistoryNonce: historyNonce}.Render()
	if err != nil {
		return worker.Result{}, err
	}
	if err := os.WriteFile(capsulePath, body, 0o600); err != nil {
		return worker.Result{}, err
	}
	cfg, err := config.Load(e.file(), e.opts())
	if err != nil {
		return worker.Result{}, err
	}
	kinds := e.opts().Kinds
	ghDir := filepath.Join(runDir, "gh-empty") // GH_CONFIG_DIR for the worker: no gh login inside
	if err := os.MkdirAll(ghDir, 0o700); err != nil {
		return worker.Result{}, err
	}
	extra := map[string]string{"GH_CONFIG_DIR": ghDir, "EFK_DIR": factory, "EFK_RUN_ID": runID, "EFK_RUN_DIR": runDir, "EFK_RESULT_PATH": filepath.Join(runDir, "result.json"), "EFK_ARTIFACTS_DIR": artDir, "EFK_WORKER_TOKEN": tok, "EFK_ACTOR_MODEL": r.Model, "EFK_ACTOR_HARNESS": r.Harness}
	if kernelSock != "" {
		extra["EFK_KERNEL_SOCK"] = kernelSock
	}
	if r.Stage == "PLAN_REVIEW" {
		extra["EFK_REVIEW_PATH"] = filepath.Join(artDir, "review.json")
	}
	env, err := worker.Env(os.Environ(), r.EnvAllow, config.WorkerSecrets(cfg, kinds), extra)
	if err != nil {
		return worker.Result{}, err
	}
	spec := worker.Spec{Dir: root, Env: env, Timeout: timeout, Prefix: prefix}
	if mem := cfg.Limits.WorkerMemoryMaxBytes(); mem > 0 {
		spec.MemoryMax, spec.SliceName = mem, factorySlice(e.absDir())
		spec.ScopeName = "efk-" + runID + "-worker-" + worker.ScopeNonce()
	}
	if r.Harness != "" {
		a, err := harness.Get(r.Harness)
		if err != nil {
			return worker.Result{}, err
		}
		sp, err := a.Build(harness.Invocation{Model: r.Model, Effort: r.Effort, CapsulePath: capsulePath, RunDir: runDir, Workspace: root,
			MCP: kit.WorkerServers(kitIDs, r.Stage)})
		if err != nil {
			return worker.Result{}, err
		}
		for p, b := range sp.Files {
			if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
				return worker.Result{}, err
			}
			if err := os.WriteFile(p, b, 0o600); err != nil {
				return worker.Result{}, err
			}
		}
		spec.Argv = resolve(sp.Argv, env)
		if sp.NDJSON {
			sf, err := os.OpenFile(filepath.Join(runDir, "stream.ndjson"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
			if err != nil {
				return worker.Result{}, err
			}
			defer func() { _ = sf.Close() }()
			spec.NDJSON, spec.Stream = true, sf
			// Only a verified streaming harness is watched for silence: a text-mode harness or a
			// `command` role may legitimately print nothing for a long time.
			spec.StallTimeout = stall
		}
	} else {
		spec.Shell = worker.Interpolate(r.Command, worker.Vars{CapsulePath: capsulePath, RunDir: runDir, ArtifactsDir: artDir, Root: root, Model: r.Model})
	}
	logf, err := os.OpenFile(filepath.Join(runDir, "worker.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return worker.Result{}, err
	}
	defer func() { _ = logf.Close() }()
	spec.Log = logf
	spec.OnStart = func(pgid int) {
		_ = os.WriteFile(filepath.Join(runDir, "pgid"), worker.PgidRecord(pgid), 0o600)
	}
	run := worker.Run
	if workerRunHook != nil {
		run = workerRunHook
	}
	res, err := run(ctx, spec)
	// Run SIGKILLs the group before returning, so the pgid is now free for reuse: drop the file
	// so `efk sweep` never signals a recycled pgid. It survives only if efk next is SIGKILLed.
	_ = os.Remove(filepath.Join(runDir, "pgid"))
	refreshActivity(r.Harness, len(efkDir) == 1, prefix, env, runDir, os.Stderr) // before captureUsage reads activity.json
	return res, err
}

// workerRunHook, when set by a test, replaces worker.Run in spawn so the test can observe the Spec.
var workerRunHook func(context.Context, worker.Spec) (worker.Result, error)

// workerPath is the PATH a worker with this env_allow gets (worker.Env passes the parent's PATH
// only when allowed).
func workerPath(envAllow []string) string {
	if slices.Contains(envAllow, "PATH") {
		return os.Getenv("PATH")
	}
	return ""
}

// harnessBinary resolves the executable of harness id on path ("" when the harness is unknown or
// the binary is not on path).
func harnessBinary(id, path string) string {
	a, err := harness.Get(id)
	if err != nil {
		return ""
	}
	sp, err := a.Build(harness.Invocation{CapsulePath: "capsule.md", RunDir: os.TempDir(), Workspace: "."})
	if err != nil || len(sp.Argv) == 0 {
		return ""
	}
	argv := resolve(sp.Argv[:1], []string{"PATH=" + path})
	if !filepath.IsAbs(argv[0]) {
		return ""
	}
	return argv[0]
}

// harnessVersionProbe returns the version of harness id's CLI as found on path, "" if unknown.
// A test seam: tests replace it to observe or order the probe.
var harnessVersionProbe = func(ctx context.Context, id, path string) string {
	bin := harnessBinary(id, path)
	if bin == "" {
		return ""
	}
	return harness.Version(ctx, bin)
}

// resolve looks argv[0] up on the worker's PATH (exec uses the parent's PATH otherwise). Relative
// PATH entries are skipped: the worker runs in the repo, so `bin` would be repo-controlled
// (review #298-1, same rule as exec.LookPath's ErrDot).
func resolve(argv, env []string) []string {
	path := ""
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, "PATH="); ok {
			path = v
		}
	}
	for _, d := range filepath.SplitList(path) {
		if !filepath.IsAbs(d) {
			continue
		}
		p := filepath.Join(d, argv[0])
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return append([]string{p}, argv[1:]...)
		}
	}
	return argv
}

// Runs implements `efk runs --by model`: claimed runs counted per model, one JSON line each.
func Runs(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("runs", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := fs.String("dir", ".factory", "factory state dir")
	by := fs.String("by", "", "group by: model")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 || *by != "model" {
		return efkerr.New("USAGE", "efk runs --by model [--dir D]")
	}
	counts := map[string]int{}
	err := eventlog.ReadFrom(context.Background(), filepath.Join(filepath.Clean(*dir), "events.jsonl"), 0, "", 0, func(ev eventlog.Event, _ int64) error {
		if ev.Type == "claimed" {
			var d eventlog.RunData
			if err := json.Unmarshal(ev.Data, &d); err == nil {
				counts[d.Model]++
			}
		}
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	models := make([]string, 0, len(counts))
	for m := range counts {
		models = append(models, m)
	}
	sort.Strings(models)
	for _, m := range models {
		if err := writeJSON(out, map[string]any{"model": m, "runs": counts[m]}); err != nil {
			return err
		}
	}
	return nil
}

// branchFor is the branch a worker commits on; PLAN roles write a plan artifact, not commits.
func branchFor(r config.Role, root string) string {
	if r.Stage == "PLAN" || r.Stage == "PLAN_REVIEW" {
		return ""
	}
	return gitOutIn(root, "symbolic-ref", "-q", "--short", "HEAD")
}

// installedSkills lists the capsule skills for a run: the built-in efk-plan for PLAN/PLAN_REVIEW;
// for PRODUCE the vendored skills of installed skill: items, sorted by (name, path). A skill whose
// dir is missing or no longer passes the audit is left out and logged. Other stages get none.
func installedSkills(e *cfgEnv, kitIDs []string, stage, runDir string) []worker.CapsuleSkill {
	if planStage(stage) {
		return planSkill(runDir)
	}
	if stage != "PRODUCE" {
		return nil
	}
	var out []worker.CapsuleSkill
	installed := map[string]*board.KitItem{}
	{
		ctx := context.Background()
		s := e.store()
		if b, err := s.Board(ctx); err == nil {
			installed = b.Kit
		}
		_ = s.Close(ctx)
	}
	for _, id := range kitIDs {
		key, ok := skillKeyOf(id)
		if !ok {
			continue
		}
		d := filepath.Join(e.skillsRoot(), key)
		a := kit.AuditSkill(os.DirFS(d))
		var item board.KitItem
		if it := installed[id]; it != nil {
			item = *it
		}
		reason := ""
		switch {
		case !a.Pass:
			reason = strings.Join(a.Reasons, "; ")
		case !subsetOf(a.Warnings, item.Warnings):
			reason = "new audit warnings"
		case item.Digest != "" && item.Digest != a.Digest:
			reason = "digest mismatch"
		}
		if reason != "" {
			if f, err := os.OpenFile(filepath.Join(runDir, "worker.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
				_, _ = fmt.Fprintf(f, "efk: skipped installed skill %s: %s\n", id, reason)
				_ = f.Close()
			}
			continue
		}
		var scripts []string
		for _, sc := range a.Scripts {
			scripts = append(scripts, filepath.Join(d, filepath.FromSlash(sc.Path)))
		}
		out = append(out, worker.CapsuleSkill{Name: a.Name, Description: a.Description, Path: filepath.Join(d, "SKILL.md"), Scripts: scripts})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Name != out[j].Name {
			return out[i].Name < out[j].Name
		}
		return out[i].Path < out[j].Path
	})
	return out
}

// subsetOf reports whether every string in got appears in allowed.
func subsetOf(got, allowed []string) bool {
	ok := map[string]bool{}
	for _, a := range allowed {
		ok[a] = true
	}
	for _, g := range got {
		if !ok[g] {
			return false
		}
	}
	return true
}

// conflictPreamble is the "Base conflict (resolve first)" capsule section for a retried PRODUCE
// task whose existing branch conflicts with origin/<base>, or "" (clean, no base, or the check
// failed: verify still refuses an unresolved conflict, so a missed hint never ships one).
func conflictPreamble(ctx context.Context, ws, base string, errw io.Writer) string {
	if base == "" {
		return ""
	}
	paths, conflicted, err := baseConflict(ctx, ws, base)
	if err != nil {
		fmt.Fprintf(errw, "efk next: base conflict check skipped: %v\n", err)
		return ""
	}
	if !conflicted {
		return ""
	}
	return baseConflictSection(base, gitOutIn(ws, "rev-parse", "--verify", "origin/"+base), paths)
}

// settleNow is the clock of throttle settlement (a test seam).
var settleNow = time.Now

// throttleParkAtCap is how many counted throttles in a row at the 5h cap park a task.
const throttleParkAtCap = 5

// runThrottle reports whether the finished run t was stopped by a provider rate or quota limit:
// non-zero exit, no result.json (the caller checked) and a signature in the last non-empty lines
// of its worker.log. A role that runs a command (no harness) never throttles.
func runThrottle(dir string, t *board.Task, runID string, res worker.Result) (harness.Throttle, bool) {
	if t.Harness == "" || res.Code == 0 {
		return harness.Throttle{}, false
	}
	b, _, err := tailConfined(dir, "runs/"+runID+"/worker.log", 64<<10)
	if err != nil {
		return harness.Throttle{}, false
	}
	return harness.DetectThrottle(t.Harness, res.Code, false, string(b), settleNow())
}

// settleThrottle records a throttled run inside the caller's Mutate: it computes Counted, Until
// and Capped from the board snapshot (so replay never reads a clock), emits harness_throttled,
// then requeues the task without using a retry (HARNESS_THROTTLED), or parks it blocked_human
// when this counted throttle is the throttleParkAtCap-th in a row at the cap.
func settleThrottle(tx *store.Tx, t *board.Task, ref eventlog.TaskRef, th harness.Throttle, now time.Time) error {
	key := board.CooldownKey(t.Harness, t.Model)
	cd, has := tx.Board.HarnessCooldowns[key]
	d := eventlog.ThrottleData{TaskRef: ref, Key: key, Harness: t.Harness, Reason: th.Reason}
	d.Counted = !has || !now.Before(cd.Until)
	if d.Counted {
		wait, capped := th.Wait(cd.Consecutive + 1)
		d.Until, d.Capped = now.Add(wait).UTC(), capped
	} else {
		d.Until = cd.Until
	}
	if _, err := tx.Emit("harness_throttled", d); err != nil {
		return err
	}
	if d.Counted && d.Capped && cd.AtCap+1 >= throttleParkAtCap {
		_, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: ref, ErrorCode: "HARNESS_THROTTLED",
			Message: fmt.Sprintf("%s hit its rate limit %d times in a row at the %s cap (%s); wait for the quota to reset, then efk unblock %s",
				key, throttleParkAtCap, harness.MaxCooldown, th.Reason, t.TaskID)})
		return err
	}
	_, err := tx.Emit("requeued", eventlog.RunData{TaskRef: ref, ErrorCode: "HARNESS_THROTTLED",
		Message: fmt.Sprintf("%s is rate limited (%s); requeued without using a retry, claims for it pause until %s", key, th.Reason, d.Until.Format(time.RFC3339))})
	return err
}

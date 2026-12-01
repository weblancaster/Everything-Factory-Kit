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
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// Result is what a worker writes to $EFK_RESULT_PATH ($EFK_RUN_DIR/result.json) before `efk submit`.
type Result struct {
	Summary string `json:"summary"`
	// Title is the optional conventional-commit PR title (<type>(<scope>): <desc>, <= 72 chars).
	Title     string   `json:"title,omitempty"`
	Artifacts []string `json:"artifacts,omitempty"`
	PR        *PRRef   `json:"pr,omitempty"`
	// Branch is the local branch (in the workspace) holding the worker's commits. EFK pushes it
	// and opens the PR (gh.pr_create effect) at release; the worker never pushes.
	Branch  string          `json:"branch,omitempty"`
	Commits []string        `json:"commits,omitempty"`
	Usage   json.RawMessage `json:"usage,omitempty"`
	// NotTested and Risks are the worker's own notes for the PR body (what it did not test,
	// what could go wrong). Untrusted text: prBody caps, strips and code-quotes every item.
	NotTested []string `json:"not_tested,omitempty"`
	Risks     []string `json:"risks,omitempty"`
	// Effects is accepted (and hashed with the rest) but not acted on until a later milestone.
	Effects json.RawMessage `json:"effects,omitempty"`
	// Question, when set, stops the task for the human instead of verifying it: submit records
	// blocked_human with board.QuestionCode, and `efk reply` answers it (at most
	// worker.MaxQuestionBytes after sanitizing; untrusted worker text).
	Question string `json:"question,omitempty"`
}

// PRRef names an already-open pull request (e.g. opened by a human); otherwise use Branch.
type PRRef struct {
	Repo    string `json:"repo"`
	Number  int    `json:"number"`
	HeadSHA string `json:"head_sha"`
}

func dirFlag(fs *flag.FlagSet) *string {
	d := ".factory"
	if v := os.Getenv("EFK_DIR"); v != "" { // set for workers, whose cwd is their workspace
		d = v
	}
	return fs.String("dir", d, "factory state dir")
}

// Submit implements `efk submit` (worker only): validate result.json, record submitted.
func Submit(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("submit", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return efkerr.New("USAGE", "efk submit [--dir D] (run by the worker, with EFK_WORKER_TOKEN)")
	}
	tok := os.Getenv("EFK_WORKER_TOKEN")
	if tok == "" {
		return efkerr.New("WORKER_TOKEN_REQUIRED", "efk submit is run by a worker; EFK_WORKER_TOKEN is not set")
	}
	// A masked worker cannot open .factory/locks or write events.jsonl: the kernel (efk next)
	// records the submit over EFK_KERNEL_SOCK. Without the socket it runs here, as before.
	if sock := os.Getenv("EFK_KERNEL_SOCK"); sock != "" && isWorker() {
		return kernelCall(context.Background(), sock, worker.RPCSubmitPath, nil, out)
	}
	return submitAs(*dir, tok, out)
}

// kernelCall posts body to path on the kernel socket as this worker and prints the JSON answer.
func kernelCall(ctx context.Context, sock, path string, body any, out io.Writer) error {
	raw, err := worker.RPCCall(ctx, sock, os.Getenv("EFK_WORKER_TOKEN"), path, body)
	if err != nil {
		return err
	}
	_, err = out.Write(append(bytes.TrimRight(raw, "\n"), '\n'))
	return err
}

// submitAs records the result.json of the run holding tok. `efk next` calls it after the worker
// exits when the worker wrote result.json but did not run `efk submit` itself.
func submitAs(dir, tok string, out io.Writer) error {
	return submitWith(dir, tok, actor, out)
}

// submitWith is submitAs with the actor chosen by the caller: the kernel records an RPC submit as
// the agent that holds tok, though its own process is no worker.
func submitWith(dir, tok string, who func(context.Context, store.Store) eventlog.Actor, out io.Writer) error {
	ctx := context.Background()
	s := store.Open(filepath.Clean(dir), store.Options{})
	defer func() { _ = s.Close(ctx) }()
	sha := worker.TokenSHA(tok)
	var failure error
	var res map[string]any
	err := s.Mutate(ctx, store.Meta{Actor: who(ctx, s)}, func(tx *store.Tx) error {
		var t *board.Task
		for _, c := range tx.Board.Tasks {
			if c.WorkerTokenSHA256 == sha && c.Status == board.StatusClaimed {
				t = c
			}
		}
		if t == nil {
			return efkerr.New("TASK_NOT_CLAIMED", "no claimed task holds this worker token")
		}
		ref := eventlog.TaskRef{TaskID: t.TaskID, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role}
		resPath := filepath.Join(filepath.Clean(dir), "runs", t.RunID, "result.json")
		raw, r, verr := readResult(resPath)
		if verr != nil && (t.Stage == "PLAN_REVIEW" || t.Role == "plan_reviewer") {
			raw, r, verr = readReviewerResult(resPath, filepath.Clean(dir), t.RunID, verr)
		}
		if verr == nil && r.Question != "" && (t.Stage == "PLAN_REVIEW" || t.Role == "plan_reviewer") {
			verr = efkerr.New("RESULT_INVALID", resPath+": a plan review cannot ask a question; put open points in review.json findings")
		}
		if verr != nil {
			failure = verr
			_, err := tx.Emit("result_invalid", eventlog.RunData{TaskRef: ref, ErrorCode: "RESULT_INVALID"})
			return err
		}
		// The exact bytes are kept as a blob: release reads the result by this hash, never the file.
		h, err := (eventlog.Blobs{Dir: filepath.Join(filepath.Clean(dir), "blobs", "sha256")}).Put(raw)
		if err != nil {
			return err
		}
		if r.Question != "" { // the worker stops for the human: no gates, no PR, until `efk reply`
			// artifacts_sha256 names the asking run's result, so the next run is told its summary.
			res = map[string]any{"task_id": t.TaskID, "run_id": t.RunID, "status": board.StatusBlockedHuman, "question": r.Question}
			_, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: ref, ErrorCode: board.QuestionCode, Message: r.Question, ArtifactsSHA256: h})
			return err
		}
		res = map[string]any{"task_id": t.TaskID, "run_id": t.RunID, "artifacts_sha256": h, "summary": r.Summary}
		_, err = tx.Emit("submitted", eventlog.RunData{TaskRef: ref, ArtifactsSHA256: h})
		return err
	})
	if err != nil {
		return err
	}
	if failure != nil {
		return failure
	}
	return writeJSON(out, res)
}

// readResult returns the canonical (re-marshalled) bytes of a valid result.json.
func readResult(p string) ([]byte, Result, error) {
	var r Result
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, r, efkerr.New("RESULT_INVALID", "read "+p+": "+err.Error())
	}
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&r); err != nil {
		return nil, r, efkerr.New("RESULT_INVALID", p+": "+err.Error())
	}
	if strings.TrimSpace(r.Summary) == "" {
		return nil, r, efkerr.New("RESULT_INVALID", p+": summary is required")
	}
	r.Question = strings.TrimSpace(worker.SanitizeOutput(r.Question, 0, 0))
	if r.Question == "" && hasKey(b, "question") {
		return nil, r, efkerr.New("RESULT_INVALID", p+": question is blank; ask one question or leave the key out")
	}
	if len(r.Question) > worker.MaxQuestionBytes {
		return nil, r, efkerr.New("RESULT_INVALID", fmt.Sprintf("%s: question is %d bytes; ask one question of at most %d bytes", p, len(r.Question), worker.MaxQuestionBytes))
	}
	c, _ := json.Marshal(r)
	return c, r, nil
}

// readReviewerResult is the plan-reviewer fallback for a result.json strict decoding rejected.
// When the real deliverable (review.json) is present and valid JSON, result.json's extra fields
// are dropped and only the summary is kept. When review.json is absent but result.json carries
// verdict/blockers/findings, the error says where to write them. strictErr is returned otherwise.
func readReviewerResult(p, dir, runID string, strictErr error) ([]byte, Result, error) {
	var r Result
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, r, strictErr
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(b, &m) != nil {
		return nil, r, strictErr // malformed JSON or wrong shape: not an extra-fields problem
	}
	if raw, ok := m["summary"]; ok {
		if json.Unmarshal(raw, &r.Summary) != nil {
			return nil, Result{}, strictErr
		}
	}
	if strings.TrimSpace(r.Summary) == "" {
		return nil, Result{}, efkerr.New("RESULT_INVALID", p+": summary is required")
	}
	if rb, found, _ := locateReview(dir, runID); found != "" && json.Valid(rb) {
		c, _ := json.Marshal(Result{Summary: r.Summary})
		return c, Result{Summary: r.Summary}, nil
	}
	for _, k := range []string{"verdict", "blockers", "findings"} {
		if _, ok := m[k]; ok {
			want := filepath.Join(dir, "artifacts", runID, "review.json")
			if abs, err := filepath.Abs(want); err == nil {
				want = abs
			}
			return nil, Result{}, efkerr.New("RESULT_INVALID", p+": result.json has "+k+" but no review.json was found; write verdict, blockers and findings to review.json at "+want+" (result.json takes only summary)")
		}
	}
	return nil, Result{}, strictErr
}

// hasKey reports whether the JSON object b has the top-level key k.
func hasKey(b []byte, k string) bool {
	var m map[string]json.RawMessage
	if json.Unmarshal(b, &m) != nil {
		return false
	}
	_, ok := m[k]
	return ok
}

// SubmittedResult returns the result recorded at submit (the blob named by artifacts_sha256).
func SubmittedResult(blobs eventlog.Blobs, sha string) (Result, error) {
	var r Result
	b, err := blobs.Get(sha)
	if err != nil {
		return r, efkerr.New("RESULT_INVALID", "submitted result blob "+sha+": "+err.Error())
	}
	if err := json.Unmarshal(b, &r); err != nil {
		return r, efkerr.New("RESULT_INVALID", "submitted result blob "+sha+": "+err.Error())
	}
	return r, nil
}

// LoadResult reads the result.json of a run (used by verify for the head check).
func LoadResult(dir, runID string) (Result, error) {
	_, r, err := readResult(filepath.Join(filepath.Clean(dir), "runs", runID, "result.json"))
	return r, err
}

// gateRunHook, when set by a test, replaces gate.Run in Verify, verifyFolder and the improve shadow
// gates so the test can observe the Spec and answer with an OOM or CGROUP_UNAVAILABLE result.
var gateRunHook func(context.Context, gate.Spec) (gate.Result, error)

// Verify implements `efk verify <task> [--base-dir D]`: EFK runs the applied gates (never the
// worker) and records verified_pass / verified_fail{max_attempts} or blocked{BASELINE_RED}.
func Verify(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("verify", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		baseDir := fs.String("base-dir", "", "clean checkout of the base branch, for the baseline gate run")
		if len(args) == 0 || strings.HasPrefix(args[0], "-") {
			return efkerr.New("USAGE", "efk verify <task_id> [--base-dir D] [--dir D]")
		}
		id := args[0]
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk verify <task_id> [--base-dir D] [--dir D]")
		}
		if isWorker() {
			return efkerr.New("VERIFY_FROM_WORKER", "a worker cannot verify its own (or any) task")
		}
		ctx := context.Background()
		runGate := gate.Run
		if gateRunHook != nil {
			runGate = gateRunHook
		}
		file, applied, _, err := e.load(ctx)
		if err != nil {
			return err
		}
		eff, _, err := config.Effective(file, applied, nil)
		if err != nil {
			return err
		}
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		b, err := s.Board(ctx)
		if err != nil {
			return err
		}
		installGitPin(b)
		t := b.Tasks[id]
		if t == nil {
			return efkerr.New("TASK_NOT_FOUND", "no task "+id)
		}
		if t.Status != board.StatusSubmitted {
			return efkerr.New("ILLEGAL_TRANSITION", fmt.Sprintf("task %s is %s, verify needs submitted", id, t.Status))
		}
		if len(eff.Gates.Commands) == 0 {
			return efkerr.New("GATES_EMPTY", "no gates.commands in the applied config; refusing to verify with nothing to run")
		}
		// sandbox.mask_credentials: no gate runs (and no verdict) unless gates can run masked.
		var prefix []string
		if eff.MaskCredentials() {
			mws := t.Workspace
			if mws == "" {
				mws, _ = filepath.Abs(".")
			}
			if prefix, err = worker.MaskPrefix(maskOptsFor(ctx, applied.Folder(), mws)); err != nil {
				return err
			}
		}
		if applied.Folder() {
			if *baseDir != "" {
				return efkerr.New("USAGE", "--base-dir is for code factories: a folder factory has no base branch")
			}
			return e.verifyFolder(ctx, s, t, eff, prefix, out, errw)
		}
		ws := t.Workspace
		if ws == "" {
			ws, _ = filepath.Abs(".")
		}
		head, err := cleanHead(ctx, ws)
		if err != nil {
			return err
		}
		var pr *PRRef // the worker-opened PR, if any: its live base is the merge-evidence target
		if r, lerr := SubmittedResult(e.blobs(), t.ArtifactsSHA256); lerr == nil {
			pr = r.PR
			if r.PR != nil && r.PR.HeadSHA != "" && r.PR.HeadSHA != head {
				return efkerr.New("HEAD_MOVED", fmt.Sprintf("result.json pr.head_sha %s is not the workspace HEAD %s", r.PR.HeadSHA, head))
			}
			if r.Branch != "" {
				if bh := gitOutIn(ws, "rev-parse", "--verify", "refs/heads/"+r.Branch); bh != head {
					return efkerr.New("HEAD_MOVED", fmt.Sprintf("result.json branch %s is at %q, not the workspace HEAD %s; check it out first", r.Branch, bh, head))
				}
			}
		}
		ref := eventlog.TaskRef{TaskID: id, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role}
		emit := func(typ string, d eventlog.RunData) error {
			d.TaskRef = ref
			return recordVerdict(ctx, s, actor(ctx, s), t, typ, d)
		}
		if msg, err := e.unresolvedBase(ctx, b, eff, t, ws, head); err != nil {
			return err
		} else if msg != "" {
			if err := emit("verified_fail", eventlog.RunData{TaskRef: ref, GateStatus: "fail", ErrorCode: "BASE_CONFLICT_UNRESOLVED", Message: msg, MaxAttempts: eff.Retries.MaxAttempts}); err != nil {
				return err
			}
			return efkerr.New("BASE_CONFLICT_UNRESOLVED", msg)
		}
		root := repoRoot(e.dir)
		spec := gate.Spec{Commands: eff.Gates.Commands, Prefix: prefix, Slots: eff.Limits.MaxConcurrentGates,
			LockDir: filepath.Join(filepath.Clean(e.dir), "locks"), Log: errw}
		if eff.Gates.Cache == "on" {
			if fp := gateFingerprint(ctx, ws, eff.Gates.Fingerprint, prefix); fp != "" {
				tree := gitOutIn(ws, "rev-parse", "--verify", "HEAD^{tree}")
				spec.Cache = &gate.Cache{Dir: gateCacheDir(e.dir), Tree: tree, Fingerprint: fp, RunID: t.RunID}
			}
		}
		spec = withGateLimits(spec, eff, e.dir, t.RunID, "base")
		gs := ""
		if *baseDir != "" {
			spec.Dir, spec.Env = *baseDir, append(gateEnv(), gateIdentity(id, *baseDir, root)...)
			if spec.Cache != nil {
				spec.Cache.Tree = gitOutIn(*baseDir, "rev-parse", "--verify", "HEAD^{tree}")
				spec.Cache.HydrationDigest = hydrationDigest(eff.Worktree, spec.Dir)
			}
			// The baseline and the task run each keep their own output tail: a task receipt never
			// holds baseline output. The tail comes first so a failing errw cannot starve it.
			baseTail := gate.NewTail(gate.ReceiptBytes)
			spec.Log = io.MultiWriter(baseTail, errw)
			br, err := runGate(ctx, spec)
			if err != nil {
				return gateRunFailed(err, emit, ref)
			}
			if br.OOM {
				return gateOOMBlock(emit, ref, id, e, baseTail, br.Codes)
			}
			if !br.OK() {
				if eff.Gates.BaselineRed != "allow" {
					d := eventlog.RunData{TaskRef: ref, ErrorCode: "BASELINE_RED", GateStatus: "baseline_red"}
					if err := e.gateReceipt(baseTail, br.Codes, &d); err != nil {
						return err
					}
					if err := emit("blocked", d); err != nil {
						return err
					}
					return efkerr.New("BASELINE_RED", "gates already fail on the base: "+strings.Join(br.Failed, ", "))
				}
				spec.Skip, gs = br.Failed, "baseline_red"
				if len(br.Failed) >= len(eff.Gates.Commands) {
					return efkerr.New("GATES_EMPTY", "every gate already fails on the base and would be skipped: "+strings.Join(br.Failed, ", "))
				}
			}
		}
		spec.Dir, spec.Env = ws, append(gateEnv(), gateIdentity(id, ws, root)...)
		if spec.Cache != nil {
			if *baseDir != "" {
				spec.Cache.Tree = gitOutIn(ws, "rev-parse", "--verify", "HEAD^{tree}")
			}
			// Per run: the baseline directory and the task worktree differ in ignored files.
			spec.Cache.HydrationDigest = hydrationDigest(eff.Worktree, spec.Dir)
		}
		spec.UnitLabel = "task"
		taskTail := gate.NewTail(gate.ReceiptBytes)
		live := openLiveGateLog(e.dir, t.RunID, errw)
		// The live files exist only while verify runs; the receipt is the record.
		defer live.discard()
		spec.Log = io.MultiWriter(taskTail, errw, live) // live last: it never fails, and never starves the tail
		spec.OnStart, spec.OnDone = live.start, live.done
		r, err := runGate(ctx, spec)
		if err != nil {
			return gateRunFailed(err, emit, ref)
		}
		// The gates must have tested exactly the committed tree: no edits, no new commits meanwhile.
		if after, err := cleanHead(ctx, ws); err != nil || after != head {
			msg := fmt.Sprintf("workspace HEAD %s changed or got dirty during the gate run", head)
			if err != nil {
				msg += ": " + err.Error()
			}
			return efkerr.New("HEAD_MOVED", msg)
		}
		if r.OOM {
			return gateOOMBlock(emit, ref, id, e, taskTail, r.Codes)
		}
		if r.OK() {
			if gs == "" {
				gs = "pass"
			}
			d := eventlog.RunData{TaskRef: ref, GateStatus: gs, VerifiedSHA: head, GateCached: r.Cached}
			d.GateNames, d.GateSkipped, d.GateMS = gateRecord(eff.Gates.Commands, r)
			e.mergeEvidence(ctx, reg, b, t, eff, pr, ws, head, &d, errw)
			if err := e.gateReceipt(taskTail, r.Codes, &d); err != nil {
				return err
			}
			if err := emit("verified_pass", d); err != nil {
				return err
			}
		} else {
			d := eventlog.RunData{TaskRef: ref, GateStatus: "fail", ErrorCode: "GATE_FAILED", MaxAttempts: eff.Retries.MaxAttempts}
			if err := e.gateReceipt(taskTail, r.Codes, &d); err != nil {
				return err
			}
			if err := emit("verified_fail", d); err != nil {
				return err
			}
		}
		return writeJSON(out, map[string]any{"task_id": id, "failed": r.Failed, "skipped": r.Skipped, "codes": r.Codes})
	}
}

// verifyFolder is verify in a folder factory, with no git: the gates run in the task's run folder
// (no baseline, no gate cache, no merge evidence), and the verified sha is the folder's outputHash.
// The hash is taken before the gates and again after; any difference (a gate wrote into the
// folder, or it was edited meanwhile) is OUTPUT_CHANGED and records no verdict, like HEAD_MOVED.
func (e *cfgEnv) verifyFolder(ctx context.Context, s store.Store, t *board.Task, eff *config.Config, prefix []string, out, errw io.Writer) error {
	root, err := folderRoot(e.dir)
	if err != nil {
		return err
	}
	ws := t.Workspace
	if !isRunFolder(root, t, ws) {
		return efkerr.New("RUN_FOLDER_INVALID", fmt.Sprintf("task %s: workspace %q is not its run folder under %s", t.TaskID, ws, filepath.Join(root, folderOutputs)))
	}
	before, err := outputHash(ws)
	if err != nil {
		return efkerr.New("RUN_FOLDER_INVALID", "read run folder: "+err.Error())
	}
	ref := eventlog.TaskRef{TaskID: t.TaskID, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role}
	emit := func(typ string, d eventlog.RunData) error {
		d.TaskRef = ref
		return recordVerdict(ctx, s, actor(ctx, s), t, typ, d)
	}
	spec := gate.Spec{Commands: eff.Gates.Commands, Prefix: prefix, Env: append(gateEnv(), gateIdentity(t.TaskID, ws, root)...),
		Slots: eff.Limits.MaxConcurrentGates, LockDir: filepath.Join(filepath.Clean(e.dir), "locks"), Dir: ws}
	spec = withGateLimits(spec, eff, e.dir, t.RunID, "folder")
	tail := gate.NewTail(gate.ReceiptBytes)
	live := openLiveGateLog(e.dir, t.RunID, errw)
	defer live.discard()
	spec.Log = io.MultiWriter(tail, errw, live) // live last: it never fails, and never starves the tail
	spec.OnStart, spec.OnDone = live.start, live.done
	runGate := gate.Run
	if gateRunHook != nil {
		runGate = gateRunHook
	}
	r, err := runGate(ctx, spec)
	if err != nil {
		return gateRunFailed(err, emit, ref)
	}
	if r.OOM {
		return gateOOMBlock(emit, ref, t.TaskID, e, tail, r.Codes)
	}
	if after, err := outputHash(ws); err != nil || after != before {
		msg := "run folder " + ws + " changed during the gate run (a gate wrote into it, or it was edited)"
		if err != nil {
			msg += ": " + err.Error()
		}
		return efkerr.New("OUTPUT_CHANGED", msg)
	}
	if r.OK() {
		d := eventlog.RunData{GateStatus: "pass", VerifiedSHA: before}
		if err := e.gateReceipt(tail, r.Codes, &d); err != nil {
			return err
		}
		if err := emit("verified_pass", d); err != nil {
			return err
		}
	} else {
		d := eventlog.RunData{GateStatus: "fail", ErrorCode: "GATE_FAILED", MaxAttempts: eff.Retries.MaxAttempts}
		if err := e.gateReceipt(tail, r.Codes, &d); err != nil {
			return err
		}
		if err := emit("verified_fail", d); err != nil {
			return err
		}
	}
	return writeJSON(out, map[string]any{"task_id": t.TaskID, "failed": r.Failed, "skipped": r.Skipped, "codes": r.Codes})
}

// gateReceipt stores one gate run's output tail (already redacted by worker.Run) as a blob and
// records it on d with every gate's exit code. An empty tail records nothing. It is called only
// for the event that will reference the receipt. A failed write is RECEIPT_WRITE_FAILED: the
// caller then emits no verdict, so the task stays submitted and verify can run again.
func (e *cfgEnv) gateReceipt(tail *gate.Tail, codes map[string]int, d *eventlog.RunData) error {
	body := tail.Bytes()
	if len(body) == 0 {
		return nil
	}
	h, err := e.blobs().Put(body)
	if err != nil {
		return efkerr.New("RECEIPT_WRITE_FAILED", "gate output receipt not stored, so no verdict was recorded: "+err.Error())
	}
	d.GateLogSHA256, d.GateCodes, d.GateLogTruncated = h, codes, tail.Truncated()
	return nil
}

// gateRecord is what verified_pass records about the gates for the PR body: every applied
// gate's name, sorted (the command text is not recorded), each skipped gate's reason, and the
// wall time of each gate that ran. gate.Spec.Skip is set only by Verify's baseline_red: allow
// branch, so every skipped gate's reason is "baseline_red".
func gateRecord(cmds map[string]string, r gate.Result) (names []string, skipped map[string]string, ms map[string]int64) {
	for n := range cmds {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range r.Skipped {
		if skipped == nil {
			skipped = map[string]string{}
		}
		skipped[n] = "baseline_red"
	}
	return names, skipped, r.Millis
}

// recordVerdict appends a verify verdict only if the task is still submitted under the same run.
// Unrelated board writes during the (long) gate run don't discard the verdict; a second verifier,
// a requeue or a cancel in the meantime does (ILLEGAL_TRANSITION).
func recordVerdict(ctx context.Context, s store.Store, a eventlog.Actor, seen *board.Task, typ string, d eventlog.RunData) error {
	return s.Mutate(ctx, store.Meta{Actor: a}, func(tx *store.Tx) error {
		cur := tx.Board.Tasks[seen.TaskID]
		if cur == nil || cur.Status != board.StatusSubmitted || cur.RunID != seen.RunID {
			st := "missing"
			if cur != nil {
				st = cur.Status + " (run " + cur.RunID + ")"
			}
			return efkerr.New("ILLEGAL_TRANSITION", fmt.Sprintf("task %s changed during verify: now %s, verified run %s", seen.TaskID, st, seen.RunID))
		}
		_, err := tx.Emit(typ, d)
		return err
	})
}

// cleanHead returns `git rev-parse HEAD` of ws, refusing (HEAD_MOVED) if the tree has any
// uncommitted or untracked change: verify only ever vouches for a commit.
func cleanHead(ctx context.Context, ws string) (string, error) {
	git := func(args ...string) (string, error) {
		b, err := gitOutput(ctx, "", append([]string{"-C", ws}, args...)...)
		return strings.TrimSpace(string(b)), err
	}
	head, err := git("rev-parse", "--verify", "HEAD")
	if err != nil {
		return "", efkerr.New("HEAD_MOVED", ws+" is not a git checkout with a commit; verify tests a committed tree")
	}
	st, err := git("status", "--porcelain")
	if err != nil {
		return "", err
	}
	if st != "" {
		return "", efkerr.New("HEAD_MOVED", ws+" has uncommitted changes; commit them first:\n"+st)
	}
	return head, nil
}

// gateEnv is what gates.fingerprint and every gate command get from the efk process. Gate
// commands get gateEnv followed by gateIdentity; the gate cache key hashes that whole env.
func gateEnv() []string {
	var env []string
	for _, k := range []string{"PATH", "HOME", "TMPDIR", "LANG"} {
		if v, ok := os.LookupEnv(k); ok {
			env = append(env, k+"="+v)
		}
	}
	return env
}

// gateIdentity is what a gate run knows about its task: EFK_TASK_ID, EFK_WORKSPACE (the absolute
// directory the gates run in) and EFK_ROOT (the absolute repo or folder-factory root). It is nil,
// never an empty or relative value, when any input is empty or a path cannot be made absolute.
// gates.fingerprint does not get it; the cache key covers it through the gate env.
func gateIdentity(taskID, workspace, root string) []string {
	if taskID == "" || workspace == "" || root == "" {
		return nil
	}
	ws, err := filepath.Abs(workspace)
	if err != nil {
		return nil
	}
	rt, err := filepath.Abs(root)
	if err != nil {
		return nil
	}
	return []string{"EFK_TASK_ID=" + taskID, "EFK_WORKSPACE=" + ws, "EFK_ROOT=" + rt}
}

var taskVerbs = map[string]struct {
	event string
	from  []string
	human bool
}{
	"requeue": {"requeued", []string{board.StatusVerifiedFail, board.StatusBlocked}, false},
	"unblock": {"unblocked", []string{board.StatusBlocked, board.StatusBlockedHuman}, true},
	"cancel":  {"task_cancelled", []string{board.StatusQueued, board.StatusClaimed, board.StatusSubmitted, board.StatusVerifiedPass, board.StatusVerifiedFail, board.StatusBlocked, board.StatusBlockedHuman}, true},
}

// TaskVerb implements `efk requeue|unblock|cancel <task> [--reason R]`.
func TaskVerb(name string) VerbFunc {
	v := taskVerbs[name]
	return func(args []string, out, errw io.Writer) error {
		fs := flag.NewFlagSet(name, flag.ContinueOnError)
		fs.SetOutput(errw)
		dir := dirFlag(fs)
		expect := fs.String("expect-status", "", "refuse with STATUS_CHANGED unless the task is in this status (the app sends the status its dialog showed)")
		usage := efkerr.New("USAGE", "efk "+name+" <task_id> [--expect-status S] [--dir D]")
		if len(args) == 0 || strings.HasPrefix(args[0], "-") {
			return usage
		}
		id := args[0]
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
			return usage
		}
		if v.human && isWorker() {
			return efkerr.New("WORKER_FORBIDDEN", "efk "+name+" is not available to workers")
		}
		ctx := context.Background()
		s := store.Open(filepath.Clean(*dir), store.Options{})
		defer func() { _ = s.Close(ctx) }()
		err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
			t := tx.Board.Tasks[id]
			if t == nil {
				return efkerr.New("TASK_NOT_FOUND", "no task "+id)
			}
			if *expect != "" && t.Status != *expect {
				return efkerr.New("STATUS_CHANGED", fmt.Sprintf("task %s is %s, not %s; it changed since you looked", id, t.Status, *expect))
			}
			if !slices.Contains(v.from, t.Status) {
				return efkerr.New("ILLEGAL_TRANSITION", fmt.Sprintf("task %s is %s; %s needs one of %s", id, t.Status, name, strings.Join(v.from, ", ")))
			}
			if name == "unblock" {
				if dep := cancelledDep(tx.Board, t); dep != "" {
					return efkerr.New("DEPENDENCY_CANCELLED", fmt.Sprintf("task %s depends on cancelled task %s; efk cancel %s and re-plan it under a new id", id, dep, id))
				}
			}
			if _, err := tx.Emit(v.event, eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: t.RunID}}); err != nil {
				return err
			}
			if name != "cancel" {
				return nil
			}
			if err := blockDependents(tx, id); err != nil {
				return err
			}
			// A cancelled task leaves nothing approvable behind: deny its open effects.
			var open []string
			for eid, ef := range tx.Board.Effects {
				if ef.TaskID == id && (ef.Status == board.EffectProposed || (ef.Status == board.EffectApproved && !ef.Attempting)) {
					open = append(open, eid)
				}
			}
			sort.Strings(open)
			for _, eid := range open {
				if _, err := tx.Emit("effect_denied", eventlog.EffectData{EffectID: eid, Reasons: []string{"task " + id + " cancelled"}}); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		return writeJSON(out, map[string]string{"task_id": id, "event": v.event})
	}
}

// Board implements `efk board`: the derived board as JSON.
func Board(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("board", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return efkerr.New("USAGE", "efk board [--dir D]")
	}
	b, err := store.Open(filepath.Clean(*dir), store.Options{}).Board(context.Background())
	if err != nil {
		return err
	}
	return writeJSON(out, b)
}

func gateCacheDir(dir string) string { return filepath.Join(filepath.Clean(dir), "cache", "gates") }

// gateChecks lists the applied gates as sorted "name: command" lines, for PRODUCE capsules.
func gateChecks(eff *config.Config) []string {
	names := make([]string, 0, len(eff.Gates.Commands))
	for n := range eff.Gates.Commands {
		names = append(names, n)
	}
	sort.Strings(names)
	out := make([]string, 0, len(names))
	for _, n := range names {
		out = append(out, n+": "+eff.Gates.Commands[n])
	}
	return out
}

// gateFingerprint runs the factory's gates.fingerprint command in ws (under prefix, the gates'
// mask, when set); empty (cache off) when unset or failing.
func gateFingerprint(ctx context.Context, ws, command string, prefix []string) string {
	if strings.TrimSpace(command) == "" {
		return ""
	}
	argv := append(append([]string(nil), prefix...), "sh", "-c", command)
	c := exec.CommandContext(ctx, argv[0], argv[1:]...)
	c.Dir, c.Env = ws, gateEnv()
	b, err := c.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// mergeGit runs read-only git in dir: stdout, exit code (-1 if git did not start), error. Tests replace it.
var mergeGit = func(ctx context.Context, dir string, args ...string) (string, int, error) {
	out, err := gitOutput(ctx, dir, args...)
	code := 0
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code = ee.ExitCode()
	} else if err != nil {
		code = -1
	}
	return string(out), code, err
}

// prBaseFn resolves an existing PR's base; tests replace it.
var prBaseFn = func(ctx context.Context, e *cfgEnv, reg *effect.Registry, repo string, n int) (string, error) {
	return e.prBase(ctx, reg, repo, n)
}

// evidenceBase mirrors openPR's base choice (release.go:217,251) without its store writes.
func evidenceBase(b board.Board, t *board.Task, eff *config.Config) (string, error) {
	bases := eff.SDLC.BaseBranches
	if len(eff.SDLC.Repos) == 0 || len(bases) == 0 {
		return "", errors.New("no applied repos/base_branches")
	}
	if len(t.DependsOn) == 0 {
		return bases[0], nil
	}
	d, err := dependencyBase(b, t, bases) // deps.go:106
	if err != nil {
		return "", err
	}
	if !slices.Contains(bases, d) {
		return "", errors.New("dependency base " + d + " not allowed")
	}
	return d, nil
}

// mergeEvidence fills d's merge fields: does head merge cleanly into the local origin/<base>
// (no fetch), and which files it changes. Best effort: any error logs one line and leaves the
// fields empty; it never changes the gate result. Factories without sdlc repos are skipped.
func (e *cfgEnv) mergeEvidence(ctx context.Context, reg *effect.Registry, b board.Board, t *board.Task, eff *config.Config,
	pr *PRRef, ws, head string, d *eventlog.RunData, errw io.Writer) {
	if len(eff.SDLC.Repos) == 0 {
		return
	}
	warn := func(msg string) { fmt.Fprintf(errw, "efk: merge evidence for %s skipped: %s\n", t.TaskID, msg) }
	var base string
	var err error
	if pr != nil && pr.Number > 0 {
		repo := pr.Repo
		if repo == "" {
			repo = eff.SDLC.Repos[0]
		}
		tctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		base, err = prBaseFn(tctx, e, reg, repo, pr.Number)
		cancel()
	} else {
		base, err = evidenceBase(b, t, eff)
	}
	if err == nil && base == "" {
		err = errors.New("empty base")
	}
	if err != nil {
		warn("base: " + err.Error())
		return
	}
	_, code, _ := mergeGit(ctx, ws, "merge-tree", "--write-tree", "origin/"+base, head)
	if code != 0 && code != 1 {
		warn(fmt.Sprintf("git merge-tree against origin/%s exited %d", base, code))
		return
	}
	out, dcode, derr := mergeGit(ctx, ws, "diff", "--name-only", "origin/"+base+"..."+head)
	if derr != nil || dcode != 0 {
		warn(fmt.Sprintf("git diff against origin/%s exited %d", base, dcode))
		return
	}
	clean := code == 0
	files := []string{}
	for _, f := range strings.Split(out, "\n") {
		if f = strings.TrimSpace(f); f != "" {
			files = append(files, f)
		}
	}
	sort.Strings(files)
	d.MergeBase, d.MergeClean, d.ChangedFiles = base, &clean, files
	d.MergeCheckedAt = time.Now().UTC().Format(time.RFC3339)
}

// unresolvedBase is why verify must refuse HEAD before running gates, or "": HEAD is the very
// commit release already parked as PR_CONFLICT for this lineage, or origin/<base> is not merged
// and merging it conflicts. A clean lag passes (release merges it as today). A failed fetch
// fails closed (FETCH_FAILED). Tasks with no resolvable base (no sdlc config) are not checked.
func (e *cfgEnv) unresolvedBase(ctx context.Context, b board.Board, eff *config.Config, t *board.Task, ws, head string) (string, error) {
	if t.Stage != "" && t.Stage != "PRODUCE" {
		return "", nil
	}
	base := taskBaseBranch(b, eff, t)
	if base == "" {
		return "", nil
	}
	if e.parkedConflictSHAs(ctx, b, t)[head] {
		return fmt.Sprintf("no new commit since the last PR_CONFLICT: HEAD %s already conflicted with %s; merge origin/%s into the task branch and resolve the conflicts", short(head), base, base), nil
	}
	paths, conflicted, err := baseConflict(ctx, ws, base)
	if err != nil {
		return "", err
	}
	if conflicted {
		return fmt.Sprintf("HEAD %s conflicts with origin/%s on %s; merge origin/%s into the task branch and resolve the conflicts", short(head), base, strings.Join(paths, ", "), base), nil
	}
	return "", nil
}

// The files `efk verify` keeps in a task run's dir while its gates run. `efk task log` returns them
// while the run has no receipt; verify removes them when it ends, verdict or not:
//   - LiveGateLogName: the gate output, redacted like the receipt (worker.Run redacts every line
//     before it reaches gate.Spec.Log), at most liveGateBytes per gate;
//   - LiveGateStateName: {"current": <running gate>, "codes": {<gate>: <exit code>}}, replaced
//     atomically as each gate starts and ends, so gate states never come from parsing output.
const (
	LiveGateLogName   = "gates.log"
	LiveGateStateName = "gates.json"
	liveGateBytes     = 256 << 10
)

// liveGateState is the content of LiveGateStateName.
type liveGateState struct {
	Current string         `json:"current,omitempty"`
	Codes   map[string]int `json:"codes"`
}

// liveGateLog writes the live gate files best effort: a file that cannot be created or written never
// fails the verify; the receipt stays the record. A worker can write in its run dir, so nothing
// there is followed: a leftover gates.log (or a planted link) is removed and recreated with O_EXCL,
// and gates.json is replaced by rename.
type liveGateLog struct {
	mu    sync.Mutex
	dir   string
	f     *os.File
	n     int  // bytes of the current gate's output written
	cut   bool // the current gate passed liveGateBytes
	state liveGateState
}

func openLiveGateLog(dir, runID string, errw io.Writer) *liveGateLog {
	l := &liveGateLog{state: liveGateState{Codes: map[string]int{}}}
	if runID == "" || runID != filepath.Base(runID) || runID == "." || runID == ".." {
		return l
	}
	l.dir = filepath.Join(filepath.Clean(dir), "runs", runID)
	p := filepath.Join(l.dir, LiveGateLogName)
	err := os.MkdirAll(l.dir, 0o700)
	if err == nil {
		if rerr := os.Remove(p); rerr != nil && !errors.Is(rerr, os.ErrNotExist) {
			err = rerr
		}
	}
	if err == nil {
		l.f, err = os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	}
	if err != nil {
		_, _ = fmt.Fprintf(errw, "efk: live gate output not written: %v\n", err)
		return l
	}
	l.save()
	return l
}

func (l *liveGateLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f == nil || l.cut {
		return len(p), nil
	}
	if room := liveGateBytes - l.n; len(p) > room {
		_, _ = l.f.Write(p[:room])
		_, _ = fmt.Fprintf(l.f, "\n[efk: live output for this gate stops here (%d KB); the receipt keeps the end of the run's output]\n", liveGateBytes>>10)
		l.cut = true
		return len(p), nil
	}
	_, _ = l.f.Write(p)
	l.n += len(p)
	return len(p), nil
}

// start is gate.Spec.OnStart: each gate gets its own liveGateBytes.
func (l *liveGateLog) start(name string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.n, l.cut, l.state.Current = 0, false, name
	l.save()
}

// done is gate.Spec.OnDone.
func (l *liveGateLog) done(name string, code int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.state.Codes[name], l.state.Current = code, ""
	l.save()
}

// save replaces LiveGateStateName atomically (temp file + rename, never following a link). The
// caller holds mu.
func (l *liveGateLog) save() {
	if l.f == nil {
		return
	}
	b, err := json.Marshal(l.state)
	if err != nil {
		return
	}
	tmp, err := os.CreateTemp(l.dir, ".gates-*.json")
	if err != nil {
		return
	}
	_, werr := tmp.Write(b)
	if cerr := tmp.Close(); werr != nil || cerr != nil || os.Rename(tmp.Name(), filepath.Join(l.dir, LiveGateStateName)) != nil {
		_ = os.Remove(tmp.Name())
	}
}

// discard closes and removes the live files: they exist only while verify runs.
func (l *liveGateLog) discard() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f == nil {
		return
	}
	_ = l.f.Close()
	l.f = nil
	_ = os.Remove(filepath.Join(l.dir, LiveGateLogName))
	_ = os.Remove(filepath.Join(l.dir, LiveGateStateName))
}

func (l *liveGateLog) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f == nil {
		return nil
	}
	err := l.f.Close()
	l.f = nil
	return err
}

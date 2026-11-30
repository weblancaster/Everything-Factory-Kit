package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// MaxTaskLogBytes is how much of a run's worker.log `efk task log` returns (its tail).
const MaxTaskLogBytes = 256 * 1024

type taskRun struct {
	RunID     string `json:"run_id"`
	StartedAt string `json:"started_at"`
	Outcome   string `json:"outcome"`
	// GateCached is copied from the run's verified_pass event: gate name -> source run id.
	GateCached map[string]string `json:"gate_cached,omitempty"`
	// ErrorCode and the gate receipt are copied from the run's verdict: its verified_pass,
	// verified_fail or blocked event (the last one). verdict is that event's type: Outcome moves
	// on (the daemon requeues a failed run), the verdict stays.
	ErrorCode        string         `json:"error_code,omitempty"`
	GateLogSHA256    string         `json:"gate_log_sha256,omitempty"`
	GateCodes        map[string]int `json:"gate_codes,omitempty"`
	GateLogTruncated bool           `json:"gate_log_truncated,omitempty"`
	verdict          string
	FeedbackSHA256   string `json:"feedback_sha256,omitempty"`
	// throttled: the run ended on a harness_throttled (a rate limit, not a failure of the task).
	throttled bool
	// Usage fields are copied from the run's run_usage event; all absent without one.
	Model            string         `json:"model,omitempty"`
	ModelSource      string         `json:"model_source,omitempty"`
	InputTokens      *int64         `json:"input_tokens,omitempty"`
	OutputTokens     *int64         `json:"output_tokens,omitempty"`
	CacheReadTokens  *int64         `json:"cache_read_tokens,omitempty"`
	CacheWriteTokens *int64         `json:"cache_write_tokens,omitempty"`
	CostUSD          *float64       `json:"cost_usd,omitempty"`
	PriceTable       string         `json:"price_table,omitempty"`
	UsageSource      string         `json:"usage_source,omitempty"`
	Tools            map[string]int `json:"tools,omitempty"`
	Skills           []string       `json:"skills,omitempty"`
	ActivitySource   string         `json:"activity_source,omitempty"`
	ActivityPartial  bool           `json:"activity_partial,omitempty"`
	// Harness is the harness id on the run's claimed event (absent in logs from older efk).
	Harness string `json:"harness,omitempty"`
	// Message is the human-readable detail of the run's verdict event (e.g. which base conflicts).
	Message string `json:"message,omitempty"`
}

// timelineEvent is one lifecycle event in `efk task show` / `efk plan show`: its type, its time
// (RFC 3339 UTC), the run it belongs to (task events with one) and a review's verdict
// (plan_reviewed). The desktop derives stage times and durations from these.
type timelineEvent struct {
	Type    string `json:"type"`
	At      string `json:"at"`
	RunID   string `json:"run_id,omitempty"`
	Verdict string `json:"verdict,omitempty"`
}

// taskEventTypes are the events that move a task (board taskMoves) plus task_queued.
var taskEventTypes = map[string]bool{
	"task_queued": true, "claimed": true, "submitted": true, "checkpoint_passed": true, "verified_pass": true,
	"verified_fail": true, "requeued": true, "blocked": true, "blocked_human": true, "unblocked": true,
	"claim_expired": true, "result_invalid": true, "task_cancelled": true,
}

// taskRead is what one board read plus one event-log scan know about a task.
type taskRead struct {
	task       *board.Task
	runs       []taskRun
	events     []timelineEvent
	releasedAt string
	merges     []mergeRef
}

// taskRuns lists a task's runs oldest first: one per claimed event, started_at the claim time
// (RFC 3339 UTC), outcome the last event recorded for that run ("claimed" while it is open).
func taskRuns(ctx context.Context, s store.Store, id string) (found bool, status string, attempt int, lastErr string, runs []taskRun, err error) {
	r, err := readTask(ctx, s, id)
	if r == nil {
		return false, "", 0, "", nil, err
	}
	return true, r.task.Status, r.task.Attempt, r.task.LastError, r.runs, err
}

// readTask reads task id from the board and scans the event log once for its runs, its lifecycle
// events, its merge effects (for the PR number) and the time its merge executed. nil when the task
// does not exist.
func readTask(ctx context.Context, s store.Store, id string) (*taskRead, error) {
	b, err := s.Board(ctx)
	if err != nil {
		return nil, err
	}
	t := b.Tasks[id]
	if t == nil {
		return nil, nil
	}
	r := &taskRead{task: t, runs: []taskRun{}, events: []timelineEvent{}}
	idx := map[string]int{}
	err = s.Tail(ctx, 0, func(ev eventlog.Event) error {
		at := ev.TS.UTC().Format(time.RFC3339)
		if ev.Type == "effect_proposed" || ev.Type == "effect_executed" {
			var d eventlog.EffectData
			if json.Unmarshal(ev.Data, &d) != nil {
				return nil
			}
			if ev.Type == "effect_proposed" && d.Kind == MergeKind && d.TaskID == id {
				r.merges = append(r.merges, mergeRef{ev.Seq, d.ParamsSHA256})
			}
			if ef := b.Effects[d.EffectID]; ev.Type == "effect_executed" && ef != nil && (ef.Kind == MergeKind || ef.Kind == OutputKind) && ef.TaskID == id {
				r.releasedAt = at
			}
			return nil
		}
		var d eventlog.RunData
		if json.Unmarshal(ev.Data, &d) != nil || d.TaskID != id {
			return nil
		}
		if taskEventTypes[ev.Type] {
			r.events = append(r.events, timelineEvent{Type: ev.Type, At: at, RunID: d.RunID})
		}
		if d.RunID == "" {
			return nil
		}
		if ev.Type == "claimed" {
			if _, ok := idx[d.RunID]; !ok {
				idx[d.RunID] = len(r.runs)
				r.runs = append(r.runs, taskRun{RunID: d.RunID, StartedAt: at, Outcome: "claimed", Harness: d.Harness})
			}
			return nil
		}
		if ev.Type == "run_usage" { // usage is not a lifecycle outcome: it never changes Outcome
			var u eventlog.UsageData
			if i, ok := idx[d.RunID]; ok && json.Unmarshal(ev.Data, &u) == nil {
				run := &r.runs[i]
				run.Model, run.ModelSource, run.UsageSource, run.PriceTable, run.CostUSD = u.Model, u.ModelSource, u.UsageSource, u.PriceTable, u.CostUSD
				run.Tools, run.Skills, run.ActivitySource, run.ActivityPartial = u.Tools, u.Skills, u.ActivitySource, u.ActivityPartial
				run.InputTokens, run.OutputTokens, run.CacheReadTokens, run.CacheWriteTokens = &u.InputTokens, &u.OutputTokens, &u.CacheReadTokens, &u.CacheWriteTokens
			}
			return nil
		}
		if ev.Type == "harness_throttled" { // not an outcome: the requeued or blocked_human after it is
			if i, ok := idx[d.RunID]; ok {
				r.runs[i].throttled = true
			}
			return nil
		}
		if i, ok := idx[d.RunID]; ok {
			r.runs[i].Outcome = ev.Type
			if ev.Type == "verified_pass" && len(d.GateCached) > 0 {
				r.runs[i].GateCached = d.GateCached
			}
			if ev.Type == "verified_pass" || ev.Type == "verified_fail" || ev.Type == "blocked" {
				run := &r.runs[i]
				run.verdict, run.ErrorCode, run.Message = ev.Type, d.ErrorCode, d.Message
				run.GateLogSHA256, run.GateCodes, run.GateLogTruncated = d.GateLogSHA256, d.GateCodes, d.GateLogTruncated
				run.FeedbackSHA256 = d.FeedbackSHA256
			}
		}
		return nil
	})
	return r, err
}

func taskNotFound(id string) error { return efkerr.New("TASK_NOT_FOUND", "no task "+id) }

// taskShow implements `efk task show <task> [--dir D]` (read-only).
func taskShow(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk task show <task_id> [--dir D]")
	fs := flag.NewFlagSet("task show", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	if len(args) == 0 || len(args[0]) == 0 || args[0][0] == '-' {
		return usage
	}
	id := args[0]
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	ctx := context.Background()
	s := store.Open(filepath.Clean(*dir), store.Options{})
	defer func() { _ = s.Close(ctx) }()
	r, err := readTask(ctx, s, id)
	if err != nil {
		return err
	}
	if r == nil {
		return taskNotFound(id)
	}
	t := r.task
	blobs := eventlog.Blobs{Dir: filepath.Join(filepath.Clean(*dir), "blobs", "sha256")}
	res := map[string]any{"id": id, "status": t.Status, "attempt": t.Attempt, "last_error": t.LastError, "runs": r.runs, "events": r.events}
	// Additive stage fields (desktop task view); each is omitted when empty.
	for k, v := range map[string]string{"stage": t.Stage, "role": t.Role, "last_message": t.LastMessage, "verified_sha": t.VerifiedSHA, "released_base": t.ReleasedBase, "released_at": r.releasedAt} {
		if v != "" {
			res[k] = v
		}
	}
	if t.Merge != nil {
		res["merge"] = t.Merge
	}
	if pr := mergePR(blobs, r.merges); pr != nil {
		res["pr"] = *pr
	}
	// A folder factory task: its run folder, and whether outputs/<workflow>/latest names it.
	if rel, latest, ok := taskOutput(*dir, t); ok {
		res["output"], res["latest"] = rel, latest
	}
	if b, berr := s.Board(ctx); berr == nil {
		res["auto_approve"] = taskAutoApproveView(b.Tasks[id])
		if pl := taskPlan(b, blobs, b.Tasks[id]); pl != nil {
			res["plan"] = pl
		}
	}
	return writeJSON(out, res)
}

// taskLog implements `efk task log <task> [--run R] [--dir D]` (read-only): the last 256 KB of
// the run's worker.log plus its result.json and its gate receipt. The run must belong to the task.
func taskLog(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk task log <task_id> [--run R] [--dir D]")
	fs := flag.NewFlagSet("task log", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	run := fs.String("run", "", "run id (default: the latest run)")
	if len(args) == 0 || len(args[0]) == 0 || args[0][0] == '-' {
		return usage
	}
	id := args[0]
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	ctx := context.Background()
	s := store.Open(filepath.Clean(*dir), store.Options{})
	defer func() { _ = s.Close(ctx) }()
	found, _, _, _, runs, err := taskRuns(ctx, s, id)
	if err != nil {
		return err
	}
	if !found {
		return taskNotFound(id)
	}
	runID := *run
	switch {
	case runID == "" && len(runs) > 0:
		runID = runs[len(runs)-1].RunID
	case runID == "":
		res := map[string]any{"run_id": "", "worker_log": "", "result": nil, "truncated": false}
		addGateLog(res, eventlog.Blobs{}, taskRun{})
		addLiveGateLog(res, "")
		return writeJSON(out, res)
	default:
		ok := false
		for _, r := range runs {
			ok = ok || r.RunID == runID
		}
		if !ok {
			return efkerr.New("RUN_NOT_FOUND", "task "+id+" has no run "+runID)
		}
	}
	runDir := filepath.Join(filepath.Clean(*dir), "runs", runID)
	logText, truncated, err := tailFile(filepath.Join(runDir, "worker.log"), MaxTaskLogBytes)
	if err != nil {
		return err
	}
	var result any
	if b, err := os.ReadFile(filepath.Join(runDir, "result.json")); err == nil {
		var raw json.RawMessage
		if json.Unmarshal(b, &raw) == nil {
			result = raw
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	res := map[string]any{"run_id": runID, "worker_log": logText, "result": result, "truncated": truncated}
	for _, r := range runs {
		if r.RunID == runID {
			addGateLog(res, eventlog.Blobs{Dir: filepath.Join(filepath.Clean(*dir), "blobs", "sha256")}, r)
		}
	}
	addLiveGateLog(res, runDir)
	return writeJSON(out, res)
}

// maxLiveGateLogRead bounds the read of LiveGateLogName (liveGateBytes per gate, so 16 gates).
const maxLiveGateLogRead = 4 << 20

// addLiveGateLog adds what `efk verify` keeps while the run's gates run (see LiveGateLogName):
// gate_live ({current, codes}), gate_log_live (the last MaxTaskLogBytes of the output) and
// gate_log_live_truncated. They are null/false once the run has a receipt, and on any read problem:
// the live view is best effort and never fails `task log`. Both files are read confined to the run
// dir, where a worker can write: links, FIFOs and other non-regular files read as absent.
func addLiveGateLog(res map[string]any, runDir string) {
	res["gate_live"], res["gate_log_live"], res["gate_log_live_truncated"] = nil, nil, false
	if res["gate_log_sha256"] != nil || runDir == "" {
		return
	}
	b, err := readConfined(runDir, LiveGateStateName, 64<<10)
	var st liveGateState
	if err != nil || json.Unmarshal(b, &st) != nil || st.Codes == nil {
		return
	}
	res["gate_live"] = st
	body, err := readConfinedN(runDir, LiveGateLogName, maxLiveGateLogRead, true)
	if err != nil {
		return
	}
	cut := false
	if len(body) > MaxTaskLogBytes {
		body, cut = body[len(body)-MaxTaskLogBytes:], true
	}
	res["gate_log_live"], res["gate_log_live_truncated"] = strings.ToValidUTF8(string(body), "\uFFFD"), cut
}

// addGateLog adds run r's gate receipt to a task log. gate_log is the last MaxTaskLogBytes of the
// receipt blob as valid UTF-8 (gate_log_display_truncated says whether that cut applied), or null
// when the run has no receipt or its blob cannot be read (gate_log_error then says why, e.g. a
// blob that no longer matches its hash). gate_log_truncated is the capture flag from the event.
func addGateLog(res map[string]any, blobs eventlog.Blobs, r taskRun) {
	res["gate_log"], res["gate_log_sha256"], res["gate_codes"] = nil, nil, nil
	res["gate_log_truncated"], res["gate_log_display_truncated"] = r.GateLogTruncated, false
	if r.GateLogSHA256 == "" {
		return
	}
	res["gate_log_sha256"], res["gate_codes"] = r.GateLogSHA256, r.GateCodes
	body, err := blobs.Get(r.GateLogSHA256)
	if err != nil {
		res["gate_log_error"] = err.Error()
		return
	}
	if len(body) > MaxTaskLogBytes {
		body, res["gate_log_display_truncated"] = body[len(body)-MaxTaskLogBytes:], true
	}
	res["gate_log"] = strings.ToValidUTF8(string(body), "\uFFFD")
}

// tailFile returns the last max bytes of path ("" when it does not exist).
func tailFile(path string, max int64) (string, bool, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return "", false, err
	}
	off, truncated := int64(0), false
	if fi.Size() > max {
		off, truncated = fi.Size()-max, true
	}
	buf := make([]byte, fi.Size()-off)
	if _, err := f.ReadAt(buf, off); err != nil && !errors.Is(err, io.EOF) {
		return "", false, err
	}
	return string(buf), truncated, nil
}

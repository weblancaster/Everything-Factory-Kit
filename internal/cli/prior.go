package cli

import (
	"context"
	"path/filepath"
	"sort"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// The Previous attempt output a retry capsule quotes: the last 200 lines, at most 16 KiB.
const (
	priorLines = 200
	priorBytes = 16 << 10
)

// The Previous attempt worker log a retry capsule quotes: at most 16 KiB (the gate output's cap),
// taken from the last 64 KiB of runs/<run>/worker.log (room for the escapes SanitizeOutput drops).
// priorLog reads one byte more than that window: LogTail drops a cut window's first line as
// partial, and when that extra byte is a newline the window starts on a line and keeps it.
const (
	priorLogBytes = 16 << 10
	priorLogRead  = 64 << 10
)

// priorAttempt is the Previous attempt section of a retried PRODUCE claim, or nil. It looks only
// at the run right before the one just claimed (runID); older runs are never used. It carries
// that run's gate failure when the run ended verified_fail with GATE_FAILED and a gate receipt,
// and the end of its worker.log when that is a non-empty regular file in its run dir; nil when it
// has neither. t is the task as it was before the claim, so t.Attempt is that run's attempt
// number. The claim's store is already closed: the lookup opens its own. A receipt blob that
// cannot be read (missing, tampered) still gives the gate part, whose output then names the
// error. The nonce is drawn here, once per claim.
func (e *cfgEnv) priorAttempt(ctx context.Context, t *board.Task, runID string) *worker.PriorAttempt {
	s := e.store()
	_, _, _, _, runs, err := taskRuns(ctx, s, t.TaskID)
	_ = s.Close(ctx)
	if err != nil {
		return nil
	}
	k := len(runs)
	for i, r := range runs {
		if r.RunID == runID {
			k = i
		}
	}
	if k == 0 {
		return nil
	}
	// A run that was only rate limited failed nothing: quoting it would mislead the retry, so the
	// run before it is the previous attempt (none when every earlier run was throttled).
	for k > 0 && runs[k-1].throttled {
		k--
	}
	if k == 0 {
		return nil
	}
	p := runs[k-1]
	pa := &worker.PriorAttempt{Attempt: t.Attempt, RunID: p.RunID, Log: priorLog(e.absDir(), p.RunID), Nonce: worker.NewNonce()}
	if p.verdict == "verified_fail" && p.ErrorCode == "GATE_FAILED" && p.GateLogSHA256 != "" {
		pa.Gate, pa.Codes = true, p.GateCodes
		for name, code := range p.GateCodes {
			if code != 0 {
				pa.Failed = append(pa.Failed, name)
			}
		}
		sort.Strings(pa.Failed)
		if body, err := e.blobs().Get(p.GateLogSHA256); err != nil {
			pa.Output = "(gate output unavailable: " + err.Error() + ")"
		} else {
			pa.Output = worker.SanitizeOutput(string(body), priorLines, priorBytes)
		}
	}
	if p.ErrorCode == "OUTPUT_REJECTED" && p.Message != "" {
		pa.Feedback = worker.SanitizeOutput(p.Message, priorLines, priorBytes)
	}
	if p.ErrorCode == board.PRChangesRequested && p.FeedbackSHA256 != "" {
		if body, err := e.blobs().Get(p.FeedbackSHA256); err != nil {
			pa.PRComments = "(review comments unavailable: " + err.Error() + ")"
		} else {
			pa.PRComments = worker.SanitizeOutput(string(body), priorLines, priorBytes)
		}
	}
	if !pa.Gate && pa.Log == "" && pa.Feedback == "" && pa.PRComments == "" {
		return nil
	}
	return pa
}

// priorLog is the LogTail of runs/<runID>/worker.log under factoryDir, read confined relative to
// factoryDir itself, so a symlinked runs or runs/<runID> dir is refused like a symlinked
// worker.log (also no FIFO, regular file only); "" when there is none, it cannot be read safely,
// or it is blank. It reads the last priorLogRead+1 bytes: the first is only there to tell LogTail
// whether the window starts on a line.
func priorLog(factoryDir, runID string) string {
	if runID == "" || runID != filepath.Base(runID) || runID == "." || runID == ".." {
		return ""
	}
	b, cut, err := tailConfined(factoryDir, "runs/"+runID+"/worker.log", priorLogRead+1)
	if err != nil {
		return ""
	}
	return worker.LogTail(string(b), cut, priorLogBytes)
}

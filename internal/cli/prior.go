package cli

import (
	"context"
	"sort"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// The Previous attempt output a retry capsule quotes: the last 200 lines, at most 16 KiB.
const (
	priorLines = 200
	priorBytes = 16 << 10
)

// priorAttempt is the Previous attempt section of a retried PRODUCE claim, or nil. It is set only
// when the run right before the one just claimed (runID) ended verified_fail with GATE_FAILED and
// a gate receipt; older runs are never used. t is the task as it was before the claim, so
// t.Attempt is that run's attempt number. The claim's store is already closed: the lookup opens
// its own. A receipt blob that cannot be read (missing, tampered) still gives the section, whose
// output then names the error. The nonce is drawn here, once per claim.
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
	p := runs[k-1]
	if p.verdict != "verified_fail" || p.ErrorCode != "GATE_FAILED" || p.GateLogSHA256 == "" {
		return nil
	}
	var failed []string
	for name, code := range p.GateCodes {
		if code != 0 {
			failed = append(failed, name)
		}
	}
	sort.Strings(failed)
	out := ""
	if body, err := e.blobs().Get(p.GateLogSHA256); err != nil {
		out = "(gate output unavailable: " + err.Error() + ")"
	} else {
		out = worker.SanitizeOutput(string(body), priorLines, priorBytes)
	}
	return &worker.PriorAttempt{Attempt: t.Attempt, RunID: p.RunID, Gate: true, Failed: failed, Codes: p.GateCodes, Output: out, Nonce: worker.NewNonce()}
}

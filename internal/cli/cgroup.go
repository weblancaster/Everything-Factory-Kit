package cli

import (
	"context"
	"errors"
	"fmt"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// sliceFor is the systemd slice every scoped worker and gate of the service `label` joins, so that
// stopping the factory (stopService) and sampling its resources reach them.
func sliceFor(label string) string { return "efk-" + label + ".slice" }

// factorySlice is the slice of the factory at dir on Linux; "" elsewhere (no scopes there).
func factorySlice(dir string) string {
	if serviceOS != "linux" {
		return ""
	}
	sp, err := serviceFor(dir, repoRoot(dir))
	if err != nil {
		return ""
	}
	return sliceFor(sp.Label)
}

// withGateLimits applies limits.gate_memory_max to a gate run. label tells the scopes of this call
// apart from every other gate.Run sharing the run id.
func withGateLimits(s gate.Spec, eff *config.Config, dir, runID, label string) gate.Spec {
	s.MemoryMax = eff.Limits.GateMemoryMaxBytes()
	if s.MemoryMax > 0 {
		s.SliceName = factorySlice(dir)
	}
	s.RunID, s.UnitLabel = runID, label
	return s
}

// cgroupUnavailable returns err's efkerr when it is CGROUP_UNAVAILABLE.
func cgroupUnavailable(err error) (*efkerr.Error, bool) {
	var ee *efkerr.Error
	if errors.As(err, &ee) && ee.Code == "CGROUP_UNAVAILABLE" {
		return ee, true
	}
	return nil, false
}

// blockClaimed records blocked{code} for a task still claimed by runID, so a run that cannot
// continue never stays claimed for the sweep to misreport as WORKER_GONE.
func blockClaimed(ctx context.Context, s store.Store, taskID, runID, code, msg string) error {
	return s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		t := tx.Board.Tasks[taskID]
		if t == nil || t.Status != board.StatusClaimed || t.RunID != runID {
			return nil
		}
		_, err := tx.Emit("blocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: taskID, RunID: runID}, ErrorCode: code, Message: msg})
		return err
	})
}

func workerOOMMessage(taskID string) string {
	return fmt.Sprintf("the worker exceeded limits.worker_memory_max and was killed; raise limits.worker_memory_max or reshape the task, then efk unblock %s", taskID)
}

func gateOOMMessage(taskID string) string {
	return fmt.Sprintf("a gate command exceeded limits.gate_memory_max and was killed; raise limits.gate_memory_max or reduce the gate's memory use, then efk unblock %s", taskID)
}

// gateRunFailed handles a gate.Run error inside verify: a run that could not be confined records
// blocked{CGROUP_UNAVAILABLE} (the task would otherwise stay submitted and be re-verified forever).
func gateRunFailed(err error, emit func(string, eventlog.RunData) error, ref eventlog.TaskRef) error {
	ee, ok := cgroupUnavailable(err)
	if !ok {
		return err
	}
	d := eventlog.RunData{TaskRef: ref, ErrorCode: "CGROUP_UNAVAILABLE", GateStatus: "fail",
		Message: ee.Message + "; fix the cgroup setup (efk diagnostics) or remove limits.gate_memory_max, then efk unblock " + ref.TaskID}
	if berr := emit("blocked", d); berr != nil {
		return berr
	}
	return err
}

// gateOOMBlock records blocked{GATE_OOM} with the gate receipt (like BASELINE_RED) and returns GATE_OOM.
func gateOOMBlock(emit func(string, eventlog.RunData) error, ref eventlog.TaskRef, taskID string, e *cfgEnv, tail *gate.Tail, codes map[string]int) error {
	d := eventlog.RunData{TaskRef: ref, ErrorCode: "GATE_OOM", GateStatus: "oom"}
	if err := e.gateReceipt(tail, codes, &d); err != nil {
		return err
	}
	if err := emit("blocked", d); err != nil {
		return err
	}
	return efkerr.New("GATE_OOM", gateOOMMessage(taskID))
}

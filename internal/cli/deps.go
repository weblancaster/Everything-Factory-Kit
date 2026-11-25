package cli

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// planTaskRef is the task_queued payload of plan task t: every plan-task emitter uses it, so the
// dependencies (as full ids) and the workflow id always travel with the task.
func planTaskRef(p plan.Plan, t plan.Task, stage string) eventlog.TaskRef {
	return eventlog.TaskRef{PlanID: p.ID, TaskID: p.ID + "." + t.ID, Role: t.Role, Tier: p.Tier, Stage: stage, DependsOn: p.FullDeps(t), Workflow: t.Workflow}
}

// validateDeps checks the cross-plan dependencies of p against the board (plan.Parse already
// checked the same-plan ones). Each dependency must be a task on the board that is not
// cancelled and has a producer role (PRODUCE stage or none: PLAN and PLAN_REVIEW tasks stop at
// verified_pass and never reach released). A dependency released before the board recorded where
// tasks merge has no base; it is only usable when exactly one base branch is applied.
func validateDeps(b board.Board, p plan.Plan, applied *config.Config) error {
	for _, t := range p.Tasks {
		for _, dep := range p.FullDeps(t) {
			if p.IsOwn(dep) {
				continue
			}
			dt := b.Tasks[dep]
			switch {
			case dt == nil:
				return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: depends_on %q is not a task on the board (approve the plan that holds it first)", t.ID, dep))
			case dt.Status == board.StatusCancelled:
				return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: depends_on %q is cancelled", t.ID, dep))
			}
			if r, ok := applied.Roles[dt.Role]; !ok || (r.Stage != "" && r.Stage != "PRODUCE") {
				return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: depends_on %q is not a producer task (role %q); only PRODUCE tasks are released", t.ID, dep, dt.Role))
			}
			if dt.Status == board.StatusReleased && dt.ReleasedBase == "" && len(applied.SDLC.BaseBranches) > 1 {
				return efkerr.New("PLAN_INVALID", fmt.Sprintf("task %s: depends_on %q was released before the board recorded its base and sdlc.base_branches has several entries; its code is already on a branch, so re-plan without that dependency", t.ID, dep))
			}
		}
	}
	return nil
}

// unmetDeps lists the dependencies of t that are not released (sorted as declared).
func unmetDeps(b board.Board, t *board.Task) []string {
	var out []string
	for _, d := range t.DependsOn {
		if dt := b.Tasks[d]; dt == nil || dt.Status != board.StatusReleased {
			out = append(out, d)
		}
	}
	return out
}

// cancelledDep is the first dependency of t that is cancelled ("" when none).
func cancelledDep(b board.Board, t *board.Task) string {
	for _, d := range t.DependsOn {
		if dt := b.Tasks[d]; dt != nil && dt.Status == board.StatusCancelled {
			return d
		}
	}
	return ""
}

// blockDependents moves every queued task that depends on a cancelled task to blocked_human
// (DEPENDENCY_CANCELLED), in the caller's write. cancelled names the one dependency to match;
// "" matches any cancelled dependency (the daemon's reconciliation of a cascade that never ran).
func blockDependents(tx *store.Tx, cancelled string) error {
	var ids []string
	for id, t := range tx.Board.Tasks {
		if t.Status != board.StatusQueued {
			continue
		}
		if cancelled == "" && cancelledDep(tx.Board, t) != "" || cancelled != "" && slices.Contains(t.DependsOn, cancelled) {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	for _, id := range ids {
		t := tx.Board.Tasks[id]
		dep := cancelled
		if dep == "" {
			dep = cancelledDep(tx.Board, t)
		}
		msg := fmt.Sprintf("dependency %s was cancelled", dep)
		if _, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: t.RunID}, ErrorCode: "DEPENDENCY_CANCELLED", Message: msg}); err != nil {
			return err
		}
	}
	return nil
}

// dependencyBase is the base branch a dependent task builds on and opens its PR against: the
// ReleasedBase every dependency shares. A dependency with no recorded base uses the only applied
// base branch; with several applied, EFK never guesses (DEPENDENCY_BASE_UNKNOWN). Dependencies
// that merged into different bases cannot be combined (DEPENDENCY_BASE_MISMATCH).
func dependencyBase(b board.Board, t *board.Task, bases []string) (string, error) {
	got := map[string]string{} // dep -> base
	for _, d := range t.DependsOn {
		base := ""
		if dt := b.Tasks[d]; dt != nil {
			base = dt.ReleasedBase
		}
		if base == "" {
			if len(bases) != 1 {
				return "", efkerr.New("DEPENDENCY_BASE_UNKNOWN", fmt.Sprintf("dependency %s was released before its base was recorded and sdlc.base_branches has %d entries", d, len(bases)))
			}
			base = bases[0]
		}
		got[d] = base
	}
	distinct := map[string]bool{}
	for _, v := range got {
		distinct[v] = true
	}
	if len(distinct) > 1 {
		var parts []string
		for _, d := range t.DependsOn {
			parts = append(parts, d+"→"+got[d])
		}
		return "", efkerr.New("DEPENDENCY_BASE_MISMATCH", "dependencies merged into different bases: "+strings.Join(parts, ", "))
	}
	for _, v := range got {
		return v, nil
	}
	return "", nil
}

// blockQueued moves a queued task to blocked_human with code (no-op if it is no longer queued)
// and returns the matching error for the caller to log.
func blockQueued(e *cfgEnv, id, code, msg string) error {
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		t := tx.Board.Tasks[id]
		if t == nil || t.Status != board.StatusQueued {
			return nil
		}
		_, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: t.RunID}, ErrorCode: code, Message: msg})
		return err
	})
	if err != nil {
		return err
	}
	return efkerr.New(code, msg)
}

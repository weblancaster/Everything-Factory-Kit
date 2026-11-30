package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/routine"
	"github.com/weblancaster/Everything-Factory-Kit/internal/schedule"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func (d *daemon) clock() time.Time {
	if d.now != nil {
		return d.now().UTC()
	}
	return time.Now().UTC()
}

func (d *daemon) routineStore() store.Store {
	if d.rstore != nil {
		return d.rstore
	}
	return d.e.store()
}

func routineActor(id string) eventlog.Actor {
	return eventlog.Actor{Kind: "system", ID: "routine:" + id}
}

// step runs one event of a firing as its own Mutate, OpID routine:<id>:<due_unix>:<step>, so a
// retried step that already landed is a no-op and a crash leaves only a prefix of whole steps.
func (d *daemon) step(ctx context.Context, id string, due time.Time, name string, typ string, data any) error {
	m := store.Meta{Actor: routineActor(id), OpID: fmt.Sprintf("routine:%s:%d:%s", id, due.Unix(), name), Now: d.clock}
	return d.routineStore().Mutate(ctx, m, func(tx *store.Tx) error {
		_, err := tx.Emit(typ, data)
		return err
	})
}

// planActive reports whether any task of planID is still going: not released, cancelled or blocked_human.
func planActive(b board.Board, planID string) bool {
	for _, t := range b.Tasks {
		if t.PlanID == planID {
			switch t.Status {
			case board.StatusReleased, board.StatusCancelled, board.StatusBlockedHuman:
			default:
				return true
			}
		}
	}
	return false
}

// fireRoutines is the daemon's routine step. First it repairs any interrupted firing; then, for
// each approved routine in id order, it fires the latest due slot after max(cursor, last due).
func (d *daemon) fireRoutines(ctx context.Context, applied *config.Config) error {
	s := d.routineStore()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	if len(b.Routines) == 0 || b.Killswitch {
		return nil
	}
	ids := make([]string, 0, len(b.Routines))
	for id := range b.Routines {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if ctx.Err() != nil {
			return nil
		}
		if err := d.fireRoutine(ctx, id, applied); err != nil {
			if ctx.Err() != nil {
				return nil
			}
			d.log("routine", id, err, nil)
			return err
		}
	}
	return nil
}

func (d *daemon) loadRoutine(r *board.Routine) (routine.File, error) {
	var f routine.File
	raw, err := d.e.blobs().Get(r.SHA256)
	if err != nil {
		return f, err
	}
	return f, json.Unmarshal(raw, &f)
}

func (d *daemon) fireRoutine(ctx context.Context, id string, applied *config.Config) error {
	b, err := d.routineStore().Board(ctx)
	if err != nil {
		return err
	}
	r := b.Routines[id]
	if r == nil || r.Status != "approved" {
		return nil
	}
	sc, err := schedule.Parse(r.Schedule)
	if err != nil {
		return nil
	}
	loc, err := schedule.ValidZone(r.Timezone)
	if err != nil {
		return nil
	}
	f, err := d.loadRoutine(r)
	if err != nil {
		return err
	}
	// Reconcile: an unfinished firing of the latest slot is repaired before any new slot.
	after := max(r.CursorUnix, r.LastDueUnix)
	due, ok := routine.LatestDue(sc, loc, after, d.clock())
	if !ok {
		return nil
	}
	planID := routine.PlanID(id, due)
	if pl := b.Plans[planID]; pl != nil && r.LastDueUnix < due.Unix() {
		return d.repairOrCollide(ctx, b, r, f, due, applied)
	}
	if r.LastDueUnix >= due.Unix() {
		return nil
	}
	if r.LastPlanID != "" && planActive(b, r.LastPlanID) {
		return d.skipSlot(ctx, id, due, "previous run active", "")
	}
	// The precheck runs only here, on a fresh slot: never in repairOrCollide (a partly fired slot
	// is finished, not re-decided) and never inside a Mutate.
	switch v, detail := d.runPrecheck(ctx, applied, f); v {
	case precheckCancelled:
		return nil
	case precheckSkip:
		return d.skipSlot(ctx, id, due, "precheck", "")
	case precheckFailed:
		d.log("routine_precheck", id, fmt.Errorf("%s", detail), map[string]any{"due_unix": due.Unix()})
		return d.skipSlot(ctx, id, due, "precheck", "PRECHECK_FAILED")
	}
	return d.fireSteps(ctx, b, id, f, due, applied)
}

func (d *daemon) skipSlot(ctx context.Context, id string, due time.Time, reason, code string) error {
	if err := d.step(ctx, id, due, "fired", "schedule_fired", eventlog.ScheduleData{RoutineID: id, DueUnix: due.Unix(), Result: "skipped", Reason: reason, ErrorCode: code}); err != nil {
		return err
	}
	d.log("routine_skipped", id, nil, map[string]any{"due_unix": due.Unix(), "reason": reason})
	return nil
}

// repairOrCollide handles a plan whose id matches the slot but whose firing never completed. It
// is repaired only if the plan is the routine's own: plan_added by routine:<id> with the routine's
// OpID and the template's sha. Anything else is a collision and is never touched.
func (d *daemon) repairOrCollide(ctx context.Context, b board.Board, r *board.Routine, f routine.File, due time.Time, applied *config.Config) error {
	id := r.RoutineID
	planID := routine.PlanID(id, due)
	canon, _ := json.Marshal(routine.Template(f, planID))
	want, err := d.e.blobs().Put(canon)
	if err != nil {
		return err
	}
	if b.Plans[planID].PlanSHA256 == want && d.ownPlanAdded(ctx, id, due) {
		return d.fireSteps(ctx, b, id, f, due, applied)
	}
	return d.skipSlot(ctx, id, due, "plan "+planID+" already exists", "PLAN_EXISTS")
}

// ownPlanAdded reports whether the plan_added event for this slot was written by the routine.
func (d *daemon) ownPlanAdded(ctx context.Context, id string, due time.Time) bool {
	op := fmt.Sprintf("routine:%s:%d:plan_added", id, due.Unix())
	found := false
	_ = d.routineStore().Tail(ctx, 0, func(e eventlog.Event) error {
		if e.Type == "plan_added" && e.OpID == op && e.Actor.Kind == "system" && e.Actor.ID == "routine:"+id {
			found = true
		}
		return nil
	})
	return found
}

// fireSteps emits the steps of one firing that board state shows missing, then schedule_fired.
func (d *daemon) fireSteps(ctx context.Context, b board.Board, id string, f routine.File, due time.Time, applied *config.Config) error {
	planID := routine.PlanID(id, due)
	p := routine.Template(f, planID)
	canon, _ := json.Marshal(p)
	sha, err := d.e.blobs().Put(canon)
	if err != nil {
		return err
	}
	ref := eventlog.TaskRef{PlanID: planID, Tier: p.Tier}
	if b.Plans[planID] == nil {
		if err := d.step(ctx, id, due, "plan_added", "plan_added", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha, Reason: "routine:" + id}); err != nil {
			return d.stepFailed(ctx, id, due, err)
		}
	}
	if pl := d.board(ctx, b, planID); pl == nil || pl.Status != "approved" {
		if err := d.step(ctx, id, due, "plan_approved", "plan_approved", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha, ApprovedVia: "routine", Autonomous: false}); err != nil {
			return err
		}
	}
	for _, t := range p.Tasks {
		tid := planID + "." + t.ID
		cur, err := d.routineStore().Board(ctx)
		if err != nil {
			return err
		}
		if cur.Tasks[tid] != nil {
			continue
		}
		role, ok := applied.Roles[t.Role]
		if !ok {
			return d.skipSlot(ctx, id, due, fmt.Sprintf("role %q is no longer in the applied config", t.Role), "PLAN_INVALID")
		}
		if err := d.step(ctx, id, due, "task:"+t.ID, "task_queued", planTaskRef(plan.Plan(p), t, role.Stage)); err != nil {
			return err
		}
	}
	if err := d.step(ctx, id, due, "fired", "schedule_fired", eventlog.ScheduleData{RoutineID: id, DueUnix: due.Unix(), PlanID: planID, Result: "fired"}); err != nil {
		return err
	}
	d.log("routine_fired", id, nil, map[string]any{"due_unix": due.Unix(), "plan_id": planID})
	return nil
}

func (d *daemon) board(ctx context.Context, fallback board.Board, planID string) *board.Plan {
	b, err := d.routineStore().Board(ctx)
	if err != nil {
		return fallback.Plans[planID]
	}
	return b.Plans[planID]
}

func (d *daemon) stepFailed(_ context.Context, id string, due time.Time, err error) error {
	var ee *efkerr.Error
	_ = ee
	return fmt.Errorf("routine %s slot %d: %w", id, due.Unix(), err)
}

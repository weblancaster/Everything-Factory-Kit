package overview

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// AC9: a blocked plan review gives needs_you a plan-stuck item and the planning row review_stuck.
func TestPlanStuck(t *testing.T) {
	f := newFx(t)
	f.emit(ago(5*time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}})
	f.emit(ago(4*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "p1.plan-review", PlanID: "p1", Stage: "PLAN_REVIEW", Role: "plan_reviewer"})
	f.claim(ago(3*time.Hour), "p1.plan-review")
	f.emit(ago(2*time.Hour), "blocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p1.plan-review"}, ErrorCode: "NO_RESULT"})
	o := f.build(Pending{ID: "review-stuck:p1", What: "stuck", ErrorCode: "NO_RESULT", TaskID: "p1.plan-review", LogLine: "no creds"})
	var got *Item
	for _, it := range stage(o, "needs_you").Items {
		if it.ID == "review-stuck:p1" {
			c := it
			got = &c
		}
	}
	if got == nil || got.Kind != "plan-stuck" || got.ErrorCode != "NO_RESULT" || got.TaskID != "p1.plan-review" || got.LogLine != "no creds" || got.Status != "NO_RESULT" || got.PlanID != "p1" || got.Since == nil {
		t.Fatalf("%+v", got)
	}
	pl := stage(o, "planning").Items
	if len(pl) != 1 || pl[0].Status != "review_stuck" {
		t.Fatalf("%+v", pl)
	}
	// Planner tasks never enter the task buckets (isPlanner): the stuck review is shown only as
	// the plan-stuck decision and the planning row label, not counted twice.
	if n := stage(o, "blocked").Count; n != 0 {
		t.Fatalf("blocked count %d", n)
	}
	b, _ := json.Marshal(got)
	if !strings.Contains(string(b), `"task_id":"p1.plan-review"`) || !strings.Contains(string(b), `"error_code":"NO_RESULT"`) {
		t.Fatal(string(b))
	}
	// A queued (running) review leaves the plan a plain draft.
	f2 := newFx(t)
	f2.emit(ago(5*time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}})
	f2.emit(ago(4*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "p1.plan-review", PlanID: "p1", Stage: "PLAN_REVIEW", Role: "plan_reviewer"})
	if s := stage(f2.build(), "planning").Items[0].Status; s != "draft" || f2.b.Tasks["p1.plan-review"].Status != board.StatusQueued {
		t.Fatal(s)
	}
}

// A routine whose precheck failed 3 times in a row is a needs_you item of kind routine-precheck.
func TestRoutinePrecheckPending(t *testing.T) {
	f := newFx(t)
	o := f.build(Pending{ID: "routine-precheck:nightly", What: "routine nightly precheck failed 3 times in a row", ErrorCode: "PRECHECK_FAILED"})
	var got *Item
	for _, it := range stage(o, "needs_you").Items {
		if it.ID == "routine-precheck:nightly" {
			c := it
			got = &c
		}
	}
	if got == nil || got.Kind != "routine-precheck" || got.Status != "pending" || !strings.Contains(got.Title, "failed 3 times") {
		t.Fatalf("%+v", got)
	}
}

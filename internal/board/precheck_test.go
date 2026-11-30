package board

import (
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func TestPrecheckStreak(t *testing.T) {
	b := New()
	seq := uint64(0)
	apply := func(typ string, data any) {
		t.Helper()
		seq++
		if err := Apply(&b, ev(seq, typ, data)); err != nil {
			t.Fatalf("%s: %v", typ, err)
		}
	}
	skip := func(reason, code string) {
		apply("schedule_fired", eventlog.ScheduleData{RoutineID: "r", DueUnix: int64(seq + 1), Result: "skipped", Reason: reason, ErrorCode: code})
	}
	streak := func() int { return b.Routines["r"].ConsecutivePrecheckFailures }
	want := func(n int, why string) {
		t.Helper()
		if got := streak(); got != n {
			t.Fatalf("%s: streak %d, want %d", why, got, n)
		}
	}
	apply("routine_added", eventlog.RoutineData{RoutineID: "r", RoutineSHA256: "s1", Precheck: "test -f x", PrecheckTimeout: "30s"})
	if r := b.Routines["r"]; r.Precheck != "test -f x" || r.PrecheckTimeout != "30s" {
		t.Fatalf("routine_added: %+v", r)
	}
	apply("routine_approved", eventlog.RoutineData{RoutineID: "r", RoutineSHA256: "s1"})
	skip("precheck", "PRECHECK_FAILED")
	skip("precheck", "PRECHECK_FAILED")
	want(2, "two failures")
	skip("previous run active", "")
	skip("plan r-1 already exists", "PLAN_EXISTS")
	skip("role gone", "PLAN_INVALID")
	want(2, "other skips leave the streak")
	skip("precheck", "PRECHECK_FAILED")
	want(3, "third failure")
	skip("precheck", "")
	want(0, "clean precheck skip resets")
	skip("precheck", "PRECHECK_FAILED")
	apply("schedule_fired", eventlog.ScheduleData{RoutineID: "r", DueUnix: 100, PlanID: "r-x", Result: "fired"})
	want(0, "fired resets")
	skip("precheck", "PRECHECK_FAILED")
	apply("routine_paused", eventlog.RoutineData{RoutineID: "r", RoutineSHA256: "s1"})
	want(0, "pause resets")
	apply("routine_resumed", eventlog.RoutineData{RoutineID: "r", RoutineSHA256: "s1"})
	skip("precheck", "PRECHECK_FAILED")
	want(1, "after resume")
	apply("routine_edited", eventlog.RoutineData{RoutineID: "r", RoutineSHA256: "s2"})
	want(0, "edit resets")
	if r := b.Routines["r"]; r.Precheck != "" || r.PrecheckTimeout != "" || r.SHA256 != "s2" {
		t.Fatalf("an edit without a precheck clears it: %+v", r)
	}
}

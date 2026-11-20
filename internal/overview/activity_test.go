package overview

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func ev(seq uint64, ts time.Time, typ string, d any) eventlog.Event {
	raw, _ := json.Marshal(d)
	return eventlog.Event{V: 3, Seq: seq, TS: ts, Type: typ, Data: raw}
}

// AC-1: one entry per mapped event, newest first, with the right kinds.
func TestActivityKinds(t *testing.T) {
	evs := []eventlog.Event{
		ev(1, ago(6*time.Hour), "plan_approved", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}}),
		ev(2, ago(5*time.Hour), "effect_executed", eventlog.EffectData{EffectID: "e1", Kind: "git.merge_pr"}),
		ev(3, ago(4*time.Hour), "candidate_promoted", eventlog.CandidateData{CandidateID: "c1"}),
		ev(4, ago(3*time.Hour), "killswitch_engaged", eventlog.KillswitchData{Reason: "stop"}),
		ev(5, ago(2*time.Hour), "config_applied", eventlog.ConfigData{Changes: 2}),
		ev(6, ago(1*time.Hour), "verified_fail", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1"}, ErrorCode: "GATE"}),
	}
	b := board.New()
	b.HeadSeq = 6
	o := Build(Input{Board: b, Events: evs, Now: now, Title: func(id string) string { return "T:" + id }})
	var kinds, types []string
	for _, a := range o.Activity {
		kinds = append(kinds, a.Kind)
		types = append(types, a.Type)
	}
	if got := strings.Join(kinds, ","); got != "task,factory,factory,improve,effect,plan" {
		t.Fatalf("kinds %s (types %v)", got, types)
	}
	a := o.Activity[0]
	if a.Ref != "t1" || a.Title != "T:t1" || a.At != ago(time.Hour).UTC().Format(time.RFC3339) || a.Detail != "GATE" {
		t.Errorf("%+v", a)
	}
	if o.Activity[1].Ref != "" || o.Activity[4].Ref != "e1" || o.Activity[4].Detail != "git.merge_pr" || o.Activity[5].Ref != "p1" {
		t.Errorf("%+v", o.Activity)
	}
}

// AC-2: noisy events produce no entry.
func TestActivitySkips(t *testing.T) {
	for _, typ := range []string{"claimed", "checkpoint_passed", "lesson_recorded", "tamper_detected", "result_invalid", "requeued", "eval_recorded", "conflict_rejected", "imported_v2", "brand_new_type"} {
		if _, ok := activityOf(board.New(), ev(1, now, typ, eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t"}}), func(s string) string { return s }); ok {
			t.Errorf("%s produced an entry", typ)
		}
	}
}

// AC-3: an empty log serializes "activity":[].
func TestActivityEmptyJSON(t *testing.T) {
	raw, _ := json.Marshal(Build(Input{Board: board.New(), Now: now}))
	if !strings.Contains(string(raw), `"activity":[]`) {
		t.Errorf("%s", raw)
	}
}

// Capped at MaxRecent, newest first; events past head ignored.
func TestActivityCap(t *testing.T) {
	var evs []eventlog.Event
	for i := range MaxRecent + 10 {
		evs = append(evs, ev(uint64(i+1), ago(time.Duration(100-i)*time.Minute), "killswitch_released", eventlog.KillswitchData{}))
	}
	b := board.New()
	b.HeadSeq = uint64(len(evs) - 1)
	o := Build(Input{Board: b, Events: evs, Now: now})
	if len(o.Activity) != MaxRecent || o.Activity[0].At != ago(time.Duration(100-(len(evs)-2))*time.Minute).UTC().Format(time.RFC3339) {
		t.Errorf("%d %+v", len(o.Activity), o.Activity[0])
	}
}

// effect_denied/effect_failed show their reason, not an empty kind.
func TestActivityEffectReason(t *testing.T) {
	a, ok := activityOf(board.New(), ev(1, now, "effect_failed", eventlog.EffectData{EffectID: "e1", Reasons: []string{"EXEC_ERROR"}}), func(s string) string { return s })
	if !ok || a.Detail != "EXEC_ERROR" || a.Title != "e1" {
		t.Errorf("%+v", a)
	}
}

// A task missing from the board, with a unicode title, still renders.
func TestActivityUnicodeTitle(t *testing.T) {
	a, ok := activityOf(board.New(), ev(1, now, "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "gone"}, ErrorCode: "X"}), func(string) string { return "日本語 ✓" })
	if !ok || a.Title != "日本語 ✓" || a.Ref != "gone" || a.Detail != "X" {
		t.Errorf("%+v", a)
	}
}

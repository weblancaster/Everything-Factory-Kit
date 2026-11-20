package overview

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// AC-20 (G1): plan_id on task/effect/activity rows, plans{} for referenced plans only (incl. recent).
func TestOverviewPlanFields(t *testing.T) {
	f := newFx(t)
	ts := ago(time.Hour)
	f.emit(ts, "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p"}})
	f.emit(ts, "plan_approved", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p"}})
	f.queue(ts, "p.a", "")                                       // plan p
	f.emit(ts, "task_queued", eventlog.TaskRef{TaskID: "adhoc"}) // no plan
	f.emit(ts, "effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: "p.a"}, EffectID: "e1", Kind: "git.merge_pr"})
	f.emit(ts, "effect_proposed", eventlog.EffectData{EffectID: "e2", Kind: "x"})
	f.emit(ts, "killswitch_engaged", map[string]string{"reason": "r"})
	o := Build(Input{Board: f.b, Events: f.evs, Now: now,
		Pending:   []Pending{{ID: "effect:e1"}, {ID: "effect:e2"}, {ID: "killswitch"}, {ID: "config"}},
		Title:     func(id string) string { return id },
		PlanTitle: func(id string) string { return map[string]string{"p": "Billing"}[id] }})
	items := map[string]Item{}
	for _, b := range append(append([]Bucket{}, o.Stages...), o.OffPath...) {
		for _, it := range b.Items {
			items[it.ID] = it
		}
	}
	for id, want := range map[string]string{"p.a": "p", "adhoc": "", "effect:e1": "p", "effect:e2": "", "killswitch": "", "config": ""} {
		if got := items[id].PlanID; got != want {
			t.Errorf("%s plan_id %q want %q", id, got, want)
		}
	}
	acts := map[string]string{}
	for _, a := range o.Activity {
		acts[a.Type+":"+a.Ref] = a.PlanID
	}
	for k, want := range map[string]string{"task_queued:p.a": "p", "task_queued:adhoc": "", "effect_proposed:e1": "p", "effect_proposed:e2": "", "plan_added:p": "p", "killswitch_engaged:": ""} {
		if got, ok := acts[k]; !ok || got != want {
			t.Errorf("activity %s = %q (%v) want %q", k, got, ok, want)
		}
	}
	if len(o.Plans) != 1 || o.Plans["p"].Title != "Billing" || o.Plans["p"].Status != "approved" {
		t.Fatalf("plans %+v", o.Plans)
	}
	raw, _ := json.Marshal(o)
	if !strings.Contains(string(raw), `"plans":{"p":{"title":"Billing","status":"approved"}}`) {
		t.Fatalf("%s", raw)
	}
}

// Legacy board (no plans anywhere): no plan_id keys, no plans key; old output unchanged.
func TestOverviewNoPlanOmitsFields(t *testing.T) {
	f := newFx(t)
	f.emit(ago(time.Hour), "task_queued", eventlog.TaskRef{TaskID: "adhoc"})
	o := f.build()
	raw, _ := json.Marshal(o)
	if strings.Contains(string(raw), `"plans":{`) {
		t.Fatalf("plans key: %s", raw)
	}
	for _, v := range []any{o.Activity, stage(o, "queued").Items} {
		r, _ := json.Marshal(v)
		if strings.Contains(string(r), `plan_id`) {
			t.Fatalf("plan_id key: %s", r)
		}
	}
}

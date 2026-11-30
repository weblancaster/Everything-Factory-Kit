package overview

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

var now = time.Date(2026, 11, 17, 12, 0, 0, 0, time.UTC)

// fx builds a board by appending real events through the reducer.
type fx struct {
	t    *testing.T
	b    board.Board
	evs  []eventlog.Event
	seq  uint64
	last time.Time
}

func newFx(t *testing.T) *fx { return &fx{t: t, b: board.New()} }

func (f *fx) emit(ts time.Time, typ string, d any) uint64 {
	f.t.Helper()
	raw, _ := json.Marshal(d)
	f.seq++
	e := eventlog.Event{V: 3, Seq: f.seq, TS: ts, Type: typ, Data: raw, Hash: fmt.Sprint("h", f.seq)}
	if err := board.Apply(&f.b, e); err != nil {
		f.t.Fatalf("%s: %v", typ, err)
	}
	f.evs = append(f.evs, e)
	return f.seq
}

func tref(id, plan, stage string) eventlog.TaskRef {
	return eventlog.TaskRef{TaskID: id, PlanID: plan, Stage: stage, Role: "engineer"}
}

func (f *fx) queue(ts time.Time, id, stage string) {
	f.emit(ts, "task_queued", tref(id, "p", stage))
}
func (f *fx) claim(ts time.Time, id string) {
	f.emit(ts, "claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: "r-" + id}})
}
func (f *fx) submit(ts time.Time, id string) {
	f.emit(ts, "submitted", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id}})
}
func (f *fx) pass(ts time.Time, id string) {
	f.emit(ts, "verified_pass", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id}, VerifiedSHA: "abc"})
}
func (f *fx) fail(ts time.Time, id string, max int) {
	f.emit(ts, "verified_fail", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id}, MaxAttempts: max})
}
func (f *fx) release(ts time.Time, id string, pr int) {
	eid := "merge-" + id + fmt.Sprint(f.seq)
	f.emit(ts, "effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: id}, EffectID: eid, Kind: "git.merge_pr", ParamsSHA256: fmt.Sprint(pr)})
	f.emit(ts, "effect_executed", eventlog.EffectData{EffectID: eid})
}
func (f *fx) done(ts time.Time, id string) { // queued → released
	f.queue(ts, id, "")
	f.claim(ts, id)
	f.submit(ts, id)
	f.pass(ts, id)
	f.release(ts, id, 0)
}

func (f *fx) build(pending ...Pending) Overview {
	return Build(Input{Board: f.b, Events: f.evs, Now: now, Pending: pending,
		Title: func(id string) string { return id }, PR: func(string) *int { return nil }})
}

func stage(o Overview, id string) Bucket {
	for _, b := range append(append([]Bucket{}, o.Stages...), o.OffPath...) {
		if b.ID == id {
			return b
		}
	}
	panic("no bucket " + id)
}

func ago(d time.Duration) time.Time { return now.Add(-d) }

const day = 24 * time.Hour

// AC-1 + AC-2: every task state and plan state lands in its bucket; conservation holds.
func TestStageMappingAndConservation(t *testing.T) {
	f := newFx(t)
	ts := ago(time.Hour)
	f.queue(ts, "queued", "")
	f.queue(ts, "claimed", "")
	f.claim(ts, "claimed")
	f.queue(ts, "submitted", "")
	f.claim(ts, "submitted")
	f.submit(ts, "submitted")
	f.queue(ts, "passed", "")
	f.claim(ts, "passed")
	f.submit(ts, "passed")
	f.pass(ts, "passed")
	f.done(ts, "released")
	f.done(ago(8*day), "released-old")
	f.queue(ts, "retrying", "")
	f.claim(ts, "retrying")
	f.submit(ts, "retrying")
	f.fail(ts, "retrying", 2)
	f.queue(ts, "blocked", "")
	f.claim(ts, "blocked")
	f.emit(ts, "blocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "blocked"}})
	f.queue(ts, "human", "")
	f.claim(ts, "human")
	f.emit(ts, "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "human"}, ErrorCode: "X"})
	f.queue(ts, "cancelled", "")
	f.emit(ts, "task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "cancelled"}})
	f.queue(ago(9*day), "cancelled-old", "")
	f.emit(ago(9*day), "task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "cancelled-old"}})
	// planner tasks: queued / passed are invisible; blocked_human counts in needs_you.
	f.queue(ts, "rev-q", "PLAN_REVIEW")
	f.queue(ts, "plan-pass", "PLAN")
	f.claim(ts, "plan-pass")
	f.submit(ts, "plan-pass")
	f.pass(ts, "plan-pass")
	f.queue(ts, "rev-h", "PLAN_REVIEW")
	f.claim(ts, "rev-h")
	f.emit(ts, "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "rev-h"}, ErrorCode: "PLAN_REVIEW_INVALID"})
	for id, st := range map[string]string{"pd": "draft", "pr": "reviewed", "pa": "approved", "px": "rejected"} {
		f.emit(ts, "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}, PlanSHA256: "s"})
		switch st {
		case "reviewed":
			f.emit(ts, "plan_reviewed", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}, ReviewVerdict: "PASS"})
		case "approved":
			f.emit(ts, "plan_approved", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}})
		case "rejected":
			f.emit(ts, "plan_rejected", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}})
		}
	}
	o := f.build()
	want := map[string][2]int{ // count, task_count
		"planning": {2, 0}, "queued": {1, 1}, "building": {1, 1}, "verifying": {1, 1}, "passed": {1, 1}, "released": {1, 1},
		// 3 = rev-h + human (blocked_human) + release:passed (the fixture's verified_pass task);
		// task_count stays 2 because the release row is not a task row.
		"needs_you": {3, 2}, "retrying": {1, 1}, "blocked": {1, 1}, "cancelled": {2, 1},
	}
	sum := 0
	for id, w := range want {
		b := stage(o, id)
		if b.Count != w[0] || b.TaskCount != w[1] {
			t.Errorf("%s: count/task_count %d/%d want %v", id, b.Count, b.TaskCount, w)
		}
		sum += b.TaskCount
	}
	if p := stage(o, "planning"); p.Items[0].Kind != "plan" || p.TaskCount != 0 {
		t.Errorf("planning: %+v", p)
	}
	if o.Older.Released != 1 || o.Older.Cancelled != 1 || o.Metrics.ReleasedTotal != 2 {
		t.Errorf("older %+v total %d", o.Older, o.Metrics.ReleasedTotal)
	}
	nonPlanner := 0
	for _, tk := range f.b.Tasks {
		if tk.Stage != "PLAN" && tk.Stage != "PLAN_REVIEW" {
			nonPlanner++
		}
	}
	if got := sum + o.Older.Released + o.Older.Cancelled; got != nonPlanner+1 { // +1: rev-h
		t.Errorf("conservation: %d != %d", got, nonPlanner+1)
	}
	if o.Metrics.InFlight != 4 {
		t.Errorf("in_flight %d", o.Metrics.InFlight)
	}
	if len(o.Stages) != 6 || len(o.OffPath) != 4 {
		t.Fatal("bucket counts")
	}
}

// AC-3: 7-day boundary for released, cancelled tasks and rejected plans.
func TestWindowBoundary(t *testing.T) {
	f := newFx(t)
	in, out := ago(7*day-time.Second), ago(7*day+time.Second)
	f.done(in, "in")
	f.done(out, "out")
	f.queue(in, "cin", "")
	f.emit(in, "task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "cin"}})
	f.queue(out, "cout", "")
	f.emit(out, "task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "cout"}})
	for id, ts := range map[string]time.Time{"pin": in, "pout": out} {
		f.emit(ts, "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}})
		f.emit(ts, "plan_rejected", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}})
	}
	o := f.build()
	if r := stage(o, "released"); r.TaskCount != 1 || r.Items[0].ID != "in" {
		t.Errorf("released %+v", r)
	}
	if o.Metrics.ReleasedTotal != 2 {
		t.Errorf("total %d", o.Metrics.ReleasedTotal)
	}
	c := stage(o, "cancelled")
	if c.Count != 2 || c.TaskCount != 1 {
		t.Errorf("cancelled %+v", c)
	}
}

// AC-4 + AC-24 + import-v2 MaxInt32: retry semantics and off-path since.
func TestRetrySemanticsAndSince(t *testing.T) {
	f := newFx(t)
	t0 := ago(5 * time.Hour)
	f.queue(t0, "a", "")
	f.claim(t0, "a")
	f.submit(t0, "a")
	f.fail(ago(4*time.Hour), "a", 2)
	o := f.build()
	if r := stage(o, "retrying"); r.Count != 1 || *r.Items[0].Since != ago(4*time.Hour).Format(time.RFC3339) {
		t.Fatalf("retrying %+v", r)
	}
	f.emit(ago(3*time.Hour), "requeued", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "a"}})
	f.claim(ago(3*time.Hour), "a")
	f.submit(ago(3*time.Hour), "a")
	f.fail(ago(2*time.Hour), "a", 2)
	o = f.build()
	n := stage(o, "needs_you")
	if n.Count != 1 || n.Items[0].Status != board.StatusBlockedHuman || *n.Items[0].Since != ago(2*time.Hour).Format(time.RFC3339) {
		t.Fatalf("needs_you %+v", n)
	}
	if stage(o, "retrying").Count != 0 {
		t.Fatal("retrying should be empty")
	}
	// explicit blocked_human event sets since to that event.
	f.queue(t0, "b", "")
	f.claim(t0, "b")
	f.emit(ago(time.Hour), "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "b"}, ErrorCode: "X"})
	for _, it := range stage(f.build(), "needs_you").Items {
		if it.ID == "b" && *it.Since != ago(time.Hour).Format(time.RFC3339) {
			t.Errorf("b since %s", *it.Since)
		}
	}
	// import-v2 style: no max_attempts on the event, default limit applies; huge limit stays retrying.
	f.queue(t0, "c", "")
	f.claim(t0, "c")
	f.submit(t0, "c")
	f.fail(t0, "c", 2147483647)
	for _, it := range stage(f.build(), "retrying").Items {
		if it.ID != "c" {
			t.Errorf("unexpected retrying %s", it.ID)
		}
	}
}

// AC-19 + AC-6: caps, ordering and recent.
func TestCapsAndOrdering(t *testing.T) {
	f := newFx(t)
	nq, nd := MaxItems+5, MaxRecent+2
	for i := 0; i < nq; i++ {
		f.queue(ago(time.Duration(2000-i)*time.Minute), fmt.Sprintf("q%03d", i), "")
	}
	for i := 0; i < nd; i++ {
		f.done(ago(time.Duration(60-i)*time.Second), fmt.Sprintf("d%02d", i))
	}
	o := f.build()
	q := stage(o, "queued")
	if q.Count != nq || q.TaskCount != nq || len(q.Items) != MaxItems {
		t.Fatalf("queued %d/%d/%d", q.Count, q.TaskCount, len(q.Items))
	}
	if first, last := q.Items[0].ID, q.Items[MaxItems-1].ID; first != fmt.Sprintf("q%03d", nq-1) || last != "q005" {
		t.Errorf("newest first: %s..%s", first, last)
	}
	if o.Metrics.OldestQueuedS == nil || *o.Metrics.OldestQueuedS != 2000*60 {
		t.Errorf("oldest_queued_s %v", o.Metrics.OldestQueuedS)
	}
	if len(o.Recent) != MaxRecent || o.Recent[0].At < o.Recent[MaxRecent-1].At {
		t.Errorf("recent %d newest-first violated", len(o.Recent))
	}
	b, _ := json.Marshal(o)
	if strings.Contains(string(b), `"items":null`) || !strings.Contains(string(b), `"v":1`) {
		t.Error("items must be [] never null")
	}
}

// AC-20 + AC-18: since sources for non-task items and null ordering.
func TestPendingSince(t *testing.T) {
	f := newFx(t)
	rv, ev, pr := ago(3*time.Hour), ago(2*time.Hour), ago(5*time.Hour)
	f.emit(pr, "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}})
	f.emit(rv, "plan_reviewed", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}, ReviewVerdict: "PASS"})
	f.emit(pr, "candidate_proposed", eventlog.CandidateData{CandidateID: "c1", TargetKind: "agent", TargetID: "engineer"})
	f.emit(ev, "eval_recorded", eventlog.CandidateData{CandidateID: "c1", Metric: "ab:x", Score: 1})
	f.emit(ago(4*time.Hour), "effect_proposed", eventlog.EffectData{EffectID: "e1", Kind: "git.merge_pr"})
	o := f.build(Pending{ID: "config", What: "apply"}, Pending{ID: "improve:c1", What: "promote"}, Pending{ID: "plan:p1", What: "approve"},
		Pending{ID: "effect:e1", What: "execute"}, Pending{ID: "task:x", What: "skipped"}, Pending{ID: "improve:ghost", What: "g"})
	n := stage(o, "needs_you")
	var ids []string
	for _, it := range n.Items {
		ids = append(ids, it.ID+":"+it.Kind)
	}
	// newest first: improve(-2h), plan(-3h), effect(-4h); nulls (config, improve:ghost) after, by id.
	want := "improve:c1:improve plan:p1:plan effect:e1:effect config:config improve:ghost:improve"
	if strings.Join(ids, " ") != want {
		t.Fatalf("order %v", ids)
	}
	if n.Count != 5 || n.TaskCount != 0 {
		t.Errorf("count %d task_count %d", n.Count, n.TaskCount)
	}
	for _, it := range n.Items {
		switch it.ID {
		case "plan:p1":
			if *it.Since != rv.Format(time.RFC3339) {
				t.Error("plan since")
			}
		case "improve:c1":
			if *it.Since != ev.Format(time.RFC3339) {
				t.Error("improve since")
			}
		case "config", "improve:ghost":
			if it.Since != nil {
				t.Error("null since expected")
			}
		}
	}
}

// AC-7: metrics, series, deltas and null cases.
func TestMetrics(t *testing.T) {
	f := newFx(t)
	// planner tasks must not count in pass_rate.
	f.queue(ago(time.Hour), "rv", "PLAN_REVIEW")
	f.claim(ago(time.Hour), "rv")
	f.submit(ago(time.Hour), "rv")
	f.pass(ago(time.Hour), "rv")
	f.queue(ago(time.Hour), "pl", "PLAN")
	f.claim(ago(time.Hour), "pl")
	f.submit(ago(time.Hour), "pl")
	f.fail(ago(time.Hour), "pl", 5)
	o := f.build()
	m := o.Metrics
	if m.PassRate != nil || m.OldestQueuedS != nil || m.ThroughputPerHour != 0 || m.InFlight != 0 {
		t.Fatalf("null case: %+v", m)
	}
	if m.Deltas.PassRate != nil || len(m.Series.InFlight) != 7 || len(m.Series.PassRate) != 7 || len(m.SeriesDays) != 7 || m.SeriesDays[6] != "2026-11-17" {
		t.Fatalf("series shape: %+v", m)
	}
	if b, _ := json.Marshal(m); !strings.Contains(string(b), `"throughput_per_hour":0`) {
		t.Errorf("throughput 0 must be a number: %s", b)
	}

	// 3 pass, 1 fail in window (75.0); today 00:15 release; one release 2 days ago.
	g := newFx(t)
	d2 := time.Date(2026, 11, 15, 10, 0, 0, 0, time.UTC)
	g.queue(d2, "x", "")
	g.claim(d2, "x")
	g.submit(d2, "x")
	g.fail(d2, "x", 3) // fail day 5 (index 4)
	g.emit(d2, "requeued", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "x"}})
	g.claim(d2, "x")
	g.submit(d2, "x")
	g.pass(d2, "x")
	g.release(d2, "x", 1) // pass day idx 4, release idx 4
	g.queue(ago(8*day), "old", "")
	g.claim(ago(8*day), "old")
	g.submit(ago(8*day), "old")
	g.fail(ago(8*day), "old", 3) // outside window
	early := time.Date(2026, 11, 17, 0, 15, 0, 0, time.UTC)
	g.done(early, "y") // pass at 00:15 today, release 00:15 today
	g.queue(now.Add(-time.Hour), "q", "")
	o = g.build()
	m = o.Metrics
	if m.PassRate == nil || *m.PassRate != 66.7 { // 2 pass / (2 pass + 1 fail)
		t.Fatalf("pass_rate %v", m.PassRate)
	}
	if m.ReleasedWindow != 2 || m.ReleasedTotal != 2 || m.InFlight != 1 {
		t.Errorf("%+v", m)
	}
	if m.ThroughputPerHour != 0.0 && m.ThroughputPerHour != 0.1 { // 1 release in 24h /24 = 0.04 -> 0.0
		t.Errorf("throughput %v", m.ThroughputPerHour)
	}
	if m.ThroughputPerHour != 0.0 {
		t.Errorf("release at 00:15 today must yield 0.0 (1/24 rounded), got %v", m.ThroughputPerHour)
	}
	if m.Series.Throughput[6] != m.ThroughputPerHour {
		t.Errorf("last throughput point %v != headline %v", m.Series.Throughput[6], m.ThroughputPerHour)
	}
	if m.Series.Released[4] != 1 || m.Series.Released[6] != 1 || m.Series.Released[0] != 0 {
		t.Errorf("released series %v", m.Series.Released)
	}
	if p := m.Series.PassRate[4]; p == nil || *p != 50 { // day 15: 1 fail, 1 pass
		t.Errorf("pass series[4] %v", p)
	}
	if p := m.Series.PassRate[6]; p == nil || *p != 100 {
		t.Errorf("pass series[6] %v", p)
	}
	if m.Series.PassRate[0] != nil || m.Deltas.PassRate != nil {
		t.Errorf("null endpoint => null delta")
	}
	if m.Series.InFlight[0] != 0 || m.Series.InFlight[3] != 0 || m.Series.InFlight[4] != 0 || m.Series.InFlight[6] != 1 {
		t.Errorf("in_flight series %v", m.Series.InFlight)
	}
	if m.Deltas.InFlight != 1 || m.Deltas.Released != 1 {
		t.Errorf("deltas %+v", m.Deltas)
	}
	// delta throughput = last - first
	if m.Deltas.Throughput != m.Series.Throughput[6]-m.Series.Throughput[0] {
		t.Errorf("throughput delta %v", m.Deltas.Throughput)
	}

	// 4 releases in the last 24h → 0.2; delta pass_rate non-null when both endpoints exist.
	h := newFx(t)
	d0 := time.Date(2026, 11, 11, 8, 0, 0, 0, time.UTC) // first series bucket
	h.queue(d0, "a", "")
	h.claim(d0, "a")
	h.submit(d0, "a")
	h.fail(d0, "a", 3)
	for i := 0; i < 5; i++ {
		h.done(ago(time.Duration(i+1)*time.Hour), fmt.Sprintf("r%d", i))
	}
	m = h.build().Metrics
	if m.ThroughputPerHour != 0.2 {
		t.Errorf("throughput %v", m.ThroughputPerHour)
	}
	if m.Deltas.PassRate == nil || *m.Deltas.PassRate != 100 { // 0% on first point -> 100% today
		t.Errorf("pass delta %v (series %v)", m.Deltas.PassRate, m.Series.PassRate)
	}
}

func TestTitles(t *testing.T) {
	long := strings.Repeat("é", 200) + "\nsecond line"
	if got := trimTitle(long, "id"); len([]rune(got)) != 120 || strings.Contains(got, "\n") {
		t.Errorf("trim: %d runes", len([]rune(got)))
	}
	if trimTitle("", "id") != "id" || trimTitle("\n\n", "id") != "id" {
		t.Error("missing → id")
	}
	if trimTitle("  日本語のタイトル\nbody", "id") != "日本語のタイトル" {
		t.Error("unicode")
	}
	f := newFx(t)
	f.queue(ago(time.Hour), "p.t", "")
	o := Build(Input{Board: f.b, Events: f.evs, Now: now, Title: func(string) string { return long }})
	if got := stage(o, "queued").Items[0].Title; len([]rune(got)) != 120 {
		t.Errorf("item title %d", len([]rune(got)))
	}
}

func TestEmptyBoardAndPlansOnly(t *testing.T) {
	o := Build(Input{Board: board.New(), Now: now})
	for _, b := range append(append([]Bucket{}, o.Stages...), o.OffPath...) {
		if b.Count != 0 || b.TaskCount != 0 || b.Items == nil {
			t.Errorf("%s: %+v", b.ID, b)
		}
	}
	if o.Recent == nil || o.V != 1 || o.WindowDays != 7 {
		t.Errorf("%+v", o)
	}
	f := newFx(t)
	f.emit(ago(time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "only"}})
	o = f.build()
	if p := stage(o, "planning"); p.Count != 1 || p.TaskCount != 0 || p.Items[0].Title != "only" {
		t.Errorf("%+v", p)
	}
}

// Events past the board head never leak into the output (AC-22 at the unit level).
func TestIgnoresEventsPastHead(t *testing.T) {
	f := newFx(t)
	f.done(ago(time.Hour), "a")
	base, _ := json.Marshal(f.build())
	extra := append([]eventlog.Event{}, f.evs...)
	extra = append(extra, eventlog.Event{V: 3, Seq: f.seq + 1, TS: ago(time.Minute), Type: "task_queued",
		Data: json.RawMessage(`{"task_id":"late","plan_id":"p"}`), Hash: "x"})
	got, _ := json.Marshal(Build(Input{Board: f.b, Events: extra, Now: now, Title: func(id string) string { return id }}))
	if string(base) != string(got) {
		t.Errorf("past-head event leaked:\n%s\n%s", base, got)
	}
}

// AC-1: a plan-blocked row keeps its kind and carries the review blocker count.
func TestPlanBlockedBlockers(t *testing.T) {
	f := newFx(t)
	f.emit(ago(5*time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}})
	f.emit(ago(3*time.Hour), "plan_reviewed", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}, ReviewVerdict: "BLOCK"})
	o := f.build(Pending{ID: "plan-blocked:p1", What: "blocked", Blockers: 2}, Pending{ID: "plan:p2", What: "approve", Blockers: 9})
	var got []Item
	for _, it := range stage(o, "needs_you").Items {
		got = append(got, it)
	}
	for _, it := range got {
		switch it.ID {
		case "plan-blocked:p1":
			if it.Kind != "plan-blocked" || it.Blockers != 2 {
				t.Errorf("blocked item %+v", it)
			}
		case "plan:p2":
			if it.Blockers != 0 {
				t.Errorf("plan row must not carry blockers: %+v", it)
			}
		}
	}
	if len(got) != 2 {
		t.Fatalf("items %v", got)
	}
}

// AC-7: passed items carry evidence from the stored merge check; overlaps are passed tasks only;
// Build gets no git access (Input has none) and still returns the full result.
func TestReleaseEvidence(t *testing.T) {
	f := newFx(t)
	yes, no := true, false
	pass := func(id string, clean *bool, files ...string) {
		f.queue(ago(time.Hour), id, "")
		f.claim(ago(time.Hour), id)
		f.submit(ago(time.Hour), id)
		f.emit(ago(time.Hour), "verified_pass", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id}, VerifiedSHA: "sha-" + id,
			MergeBase: "main", MergeClean: clean, ChangedFiles: files, MergeCheckedAt: "2026-11-17T11:00:00Z"})
	}
	pass("a", &yes, "x.go", "y.go")
	pass("b", &no, "y.go")
	pass("c", &yes, "z.go")
	pass("r", &yes, "x.go", "z.go") // released below: it touches a's and c's files but is not passed
	f.release(ago(time.Hour), "r", 0)
	f.queue(ago(time.Hour), "d", "")
	f.claim(ago(time.Hour), "d")
	f.submit(ago(time.Hour), "d")
	f.pass(ago(time.Hour), "d") // old-format verified_pass: no merge fields
	f.queue(ago(time.Hour), "q", "")
	o := f.build()
	got := map[string]*Evidence{}
	for _, it := range stage(o, "passed").Items {
		got[it.ID] = it.Evidence
	}
	if e := got["a"]; e == nil || !e.GatesPassed || e.MergesClean == nil || !*e.MergesClean || *e.Base != "main" || e.HeadSHA != "sha-a" || *e.CheckedAt == "" || strings.Join(e.Overlaps, ",") != "b" {
		t.Fatalf("a %+v", e)
	}
	if e := got["b"]; e == nil || *e.MergesClean || strings.Join(e.Overlaps, ",") != "a" {
		t.Fatalf("b %+v", e)
	}
	if e := got["c"]; len(e.Overlaps) != 0 {
		t.Fatalf("c %+v", e)
	}
	if e := got["d"]; e == nil || e.MergesClean != nil || e.Base != nil || e.CheckedAt != nil || e.HeadSHA != "abc" {
		t.Fatalf("d %+v", e)
	}
	raw, _ := json.Marshal(o)
	if !strings.Contains(string(raw), `"id":"d","kind":"task","title":"d","status":"verified_pass","since":"`) ||
		!strings.Contains(string(raw), `"evidence":{"gates_passed":true,"merges_clean":null,"overlaps":[],"base":null,"head_sha":"abc","checked_at":null}`) {
		t.Fatalf("json %s", raw)
	}
	if it := stage(o, "queued").Items[0]; it.Evidence != nil {
		t.Fatalf("queued item has evidence %+v", it)
	}
	if b, _ := json.Marshal(stage(o, "queued").Items[0]); !strings.Contains(string(b), `"evidence":null`) {
		t.Fatal(string(b))
	}
}

// AC-4: autonomy.plans comes from Board.Plans[id].Autonomous, sorted; empty is [].
func TestAutonomyPlans(t *testing.T) {
	raw, _ := json.Marshal(Build(Input{Board: board.New(), Now: now}))
	if !strings.Contains(string(raw), `"autonomy":{"plans":[]}`) {
		t.Fatalf("empty autonomy: %s", raw)
	}
	f := newFx(t)
	for _, id := range []string{"zeta", "alpha", "manual"} {
		f.emit(ago(3*time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}})
		f.emit(ago(2*time.Hour), "plan_approved", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}, Autonomous: id != "manual"})
	}
	if got := fmt.Sprint(f.build().Autonomy.Plans); got != "[alpha zeta]" {
		t.Fatalf("approved: %s", got)
	}
	f.emit(ago(time.Hour), "plan_autonomy_revoked", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "zeta"}})
	if got := fmt.Sprint(f.build().Autonomy.Plans); got != "[alpha]" {
		t.Fatalf("revoked: %s", got)
	}
}

// AC-4 edge: every reducer path that sets or clears Plans[id].Autonomous, including legacy
// import (re-approve without autonomy, reject after approve, re-add supersedes the plan).
func TestAutonomyPlansImportPaths(t *testing.T) {
	f := newFx(t)
	imp := func(seq uint64, typ, id string, auto bool) {
		t.Helper()
		var raw []byte
		if typ == "imported_v2" {
			raw, _ = json.Marshal(map[string]uint64{"v3_events": 100})
		} else {
			raw, _ = json.Marshal(eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}, Autonomous: auto})
		}
		f.seq = seq
		e := eventlog.Event{V: 3, Seq: seq, TS: ago(time.Hour), Type: typ, Data: raw, Hash: fmt.Sprint("h", seq),
			Actor: eventlog.Actor{Kind: "system", ID: board.ImportActorID}}
		if err := board.Apply(&f.b, e); err != nil {
			t.Fatalf("%s %s: %v", typ, id, err)
		}
	}
	imp(1, "imported_v2", "", false)
	n := uint64(1)
	step := func(typ, id string, auto bool) { n++; imp(n, typ, id, auto) }
	for _, id := range []string{"reapproved", "rejected", "readded", "kept"} {
		step("plan_added", id, false)
		step("plan_approved", id, true)
	}
	step("plan_approved", "reapproved", false) // re-approve without autonomy clears it
	step("plan_rejected", "rejected", false)   // rejected plan never releases on its own
	step("plan_added", "readded", false)       // re-add supersedes: fresh draft
	if got := fmt.Sprint(f.build().Autonomy.Plans); got != "[kept]" {
		t.Fatalf("import paths: %s", got)
	}
}

// B2 + B3: plan rows and planning tasks show the plan's `# Title`; without one they show the id.
func TestPlanTitles(t *testing.T) {
	f := newFx(t)
	f.emit(ago(5*time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "x"}})
	f.emit(ago(4*time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "bare"}})
	f.emit(ago(3*time.Hour), "plan_reviewed", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "x"}, ReviewVerdict: "BLOCK"})
	f.emit(ago(2*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "ask-x.plan", PlanID: "ask-x", Stage: "PLAN", Role: "planner"})
	f.emit(ago(time.Hour), "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "ask-x.plan"}})
	titles := map[string]string{"x": "Readable titles…", "ask-x": "Make plan titles readable"}
	o := Build(Input{Board: f.b, Events: f.evs, Now: now,
		Pending:   []Pending{{ID: "plan-blocked:x", What: "w", Blockers: 1}, {ID: "plan:x", What: "w"}, {ID: "plan:bare", What: "w"}},
		Title:     func(id string) string { return "Plan this request: make plan titles readable" },
		PlanTitle: func(id string) string { return titles[id] }, PR: func(string) *int { return nil }})
	got := map[string]string{}
	for _, b := range append(append([]Bucket{}, o.Stages...), o.OffPath...) {
		for _, it := range b.Items {
			got[b.ID+"/"+it.ID] = it.Title
		}
	}
	want := map[string]string{
		"planning/x": "Readable titles…", "planning/bare": "bare",
		"needs_you/plan-blocked:x": "Readable titles…", "needs_you/plan:x": "Readable titles…", "needs_you/plan:bare": "bare",
		"needs_you/ask-x.plan": "Make plan titles readable",
	}
	for k, w := range want {
		if got[k] != w {
			t.Errorf("%s: %q want %q (all %v)", k, got[k], w, got)
		}
	}
	// nil PlanTitle (old callers) keeps ids
	o = Build(Input{Board: f.b, Events: f.evs, Now: now, Pending: []Pending{{ID: "plan:x", What: "w"}}})
	for _, it := range stage(o, "planning").Items {
		if it.Title != it.ID {
			t.Errorf("nil PlanTitle: %+v", it)
		}
	}
}

// C7: a plan-blocked item moves to Planning (status "revising") while its revise planner task is live; a
// failed one (blocked_human) is a needs-you task row and the plan is plain plan-blocked again.
func TestPlanBlockedRevising(t *testing.T) {
	f := newFx(t)
	f.emit(ago(3*time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "x"}})
	f.emit(ago(2*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "revise-x-r1.plan", PlanID: "revise-x-r1", Stage: "PLAN", Role: "planner"})
	pend := []Pending{{ID: "plan-blocked:x", What: "w", Blockers: 2}}
	status := func() (string, map[string]bool, Overview) {
		o := Build(Input{Board: f.b, Events: f.evs, Now: now, Pending: pend})
		ids := map[string]bool{}
		st := ""
		for _, it := range stage(o, "needs_you").Items {
			ids[it.ID] = true
			if it.ID == "plan-blocked:x" {
				st = it.Status
			}
		}
		return st, ids, o
	}
	_, ids, o := status()
	if ids["plan-blocked:x"] || stage(o, "needs_you").Count != 0 {
		t.Fatal(ids, stage(o, "needs_you").Count)
	}
	found := false
	for _, it := range stage(o, "planning").Items {
		if it.ID == "x" && it.Kind == "plan" && it.Status == "revising" {
			found = true
		}
	}
	if !found {
		t.Fatalf("planning %+v", stage(o, "planning").Items)
	}
	f.emit(ago(time.Hour), "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "revise-x-r1.plan"}, ErrorCode: "PLAN_RESPONSES_INCOMPLETE"})
	st, ids, _ := status()
	if !ids["plan-blocked:x"] || st == "revising" || !ids["revise-x-r1.plan"] {
		t.Fatal(st, ids)
	}
}

// passedFx has one verified_pass build task "t" (plan p) passed at ago(time.Hour).
func passedFx(t *testing.T) *fx {
	f := newFx(t)
	f.queue(ago(2*time.Hour), "t", "")
	f.claim(ago(2*time.Hour), "t")
	f.submit(ago(2*time.Hour), "t")
	f.pass(ago(time.Hour), "t")
	return f
}

func releaseItems(o Overview) []Item {
	var out []Item
	for _, it := range stage(o, "needs_you").Items {
		if it.Kind == "release" {
			out = append(out, it)
		}
	}
	return out
}

func TestReleaseItem(t *testing.T) {
	f := passedFx(t)
	o := f.build()
	r := releaseItems(o)
	if len(r) != 1 || r[0].ID != "release:t" || r[0].Status != board.StatusVerifiedPass || r[0].PlanID != "p" ||
		r[0].Title != "t" || r[0].Since == nil || *r[0].Since != ago(time.Hour).Format(time.RFC3339) || r[0].Evidence == nil {
		t.Fatalf("release items %+v", r)
	}
	if n := stage(o, "needs_you"); n.Count != 1 || n.TaskCount != 0 {
		t.Errorf("needs_you %d/%d", n.Count, n.TaskCount)
	}
	if p := stage(o, "passed"); p.Count != 1 || p.TaskCount != 1 {
		t.Errorf("passed %d/%d", p.Count, p.TaskCount)
	}
	if o.Metrics.InFlight != 1 {
		t.Errorf("in_flight %d", o.Metrics.InFlight)
	}
}

func TestReleaseItemMergeEffects(t *testing.T) {
	prop := func(f *fx) {
		f.emit(ago(30*time.Minute), "effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: "t"}, EffectID: "e1", Kind: "git.merge_pr"})
	}
	attempt := func(f *fx) {
		f.emit(ago(20*time.Minute), "effect_approved", eventlog.EffectData{EffectID: "e1", Attempting: true})
	}
	human := func(f *fx) {
		raw, _ := json.Marshal(eventlog.EffectData{EffectID: "e1", ApprovedVia: "tty"})
		f.seq++
		e := eventlog.Event{V: 3, Seq: f.seq, TS: ago(25 * time.Minute), Type: "effect_approved", Data: raw, Hash: "h", Actor: eventlog.Actor{Kind: "human", ID: "me"}}
		if err := board.Apply(&f.b, e); err != nil {
			t.Fatal(err)
		}
		f.evs = append(f.evs, e)
	}
	cases := []struct {
		name  string
		steps []func(*fx)
		want  int
	}{
		{"proposed", []func(*fx){prop}, 0},
		{"approved attempting", []func(*fx){prop, attempt}, 0},
		{"approved not attempting (CHECKS_PENDING)", []func(*fx){func(f *fx) {
			f.emit(ago(30*time.Minute), "effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: "t"}, EffectID: "e1", Kind: "git.merge_pr", NeedsYes: true})
		}, human}, 1},
		{"failed", []func(*fx){prop, attempt, func(f *fx) { f.emit(ago(10*time.Minute), "effect_failed", eventlog.EffectData{EffectID: "e1"}) }}, 1},
		{"denied", []func(*fx){prop, func(f *fx) { f.emit(ago(10*time.Minute), "effect_denied", eventlog.EffectData{EffectID: "e1"}) }}, 1},
	}
	for _, c := range cases {
		f := passedFx(t)
		for _, s := range c.steps {
			s(f)
		}
		if got := len(releaseItems(f.build())); got != c.want {
			t.Errorf("%s: %d release items, want %d", c.name, got, c.want)
		}
	}
}

func TestReleaseItemSkipsPlannerAndReleased(t *testing.T) {
	f := newFx(t)
	f.queue(ago(time.Hour), "pl", "PLAN")
	f.claim(ago(time.Hour), "pl")
	f.submit(ago(time.Hour), "pl")
	f.pass(ago(time.Hour), "pl")
	f.done(ago(time.Hour), "done")
	if r := releaseItems(f.build()); len(r) != 0 {
		t.Fatalf("unexpected release items %+v", r)
	}
}

func askFx(t *testing.T) *fx {
	f := newFx(t)
	f.emit(ago(2*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "ask-x.plan", PlanID: "ask-x", Stage: "PLAN", Role: "planner"})
	return f
}

func buildTitled(f *fx) Overview {
	return Build(Input{Board: f.b, Events: f.evs, Now: now,
		Title:     func(id string) string { return "Plan this request: " + id },
		PlanTitle: func(id string) string { return map[string]string{"ask-x": "Make plan titles readable"}[id] },
		PR:        func(string) *int { return nil }})
}

func ids(b Bucket) []string {
	var out []string
	for _, it := range b.Items {
		out = append(out, it.ID)
	}
	return out
}

func TestInitialPlannerTaskVisible(t *testing.T) {
	f := askFx(t)
	check := func(want string) {
		t.Helper()
		o := buildTitled(f)
		pl := stage(o, "planning")
		if pl.Count != 1 || pl.Items[0].ID != "ask-x.plan" || pl.Items[0].Title != "Make plan titles readable" {
			t.Fatalf("%s: planning %+v", want, pl)
		}
		if q := stage(o, "queued"); q.Count != 0 || o.Metrics.OldestQueuedS != nil {
			t.Fatalf("planner counted as build queue: %+v", q)
		}
	}
	check("queued")
	f.claim(ago(time.Hour), "ask-x.plan")
	check("claimed")
	f.submit(ago(time.Hour), "ask-x.plan")
	check("submitted")
	f.pass(ago(30*time.Minute), "ask-x.plan")
	f.emit(ago(30*time.Minute), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "x"}})
	if got := ids(stage(buildTitled(f), "planning")); len(got) != 1 || got[0] != "x" {
		t.Fatalf("after draft: %v", got)
	}
}

func TestInitialPlannerTaskBlocked(t *testing.T) {
	f := askFx(t)
	f.claim(ago(time.Hour), "ask-x.plan")
	f.emit(ago(30*time.Minute), "blocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "ask-x.plan"}, ErrorCode: "NO_RESULT"})
	o := buildTitled(f)
	bl := stage(o, "blocked")
	if bl.Count != 1 || bl.Items[0].Title != "Make plan titles readable" || stage(o, "planning").Count != 0 {
		t.Fatalf("blocked %+v planning %+v", bl, stage(o, "planning"))
	}
	// revise- PLAN task stays skipped
	g := newFx(t)
	g.emit(ago(2*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "revise-x-r1.plan", PlanID: "revise-x-r1", Stage: "PLAN", Role: "planner"})
	g.claim(ago(time.Hour), "revise-x-r1.plan")
	g.emit(ago(30*time.Minute), "blocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "revise-x-r1.plan"}, ErrorCode: "NO_RESULT"})
	o = g.build()
	if stage(o, "blocked").Count != 0 || stage(o, "planning").Count != 0 {
		t.Fatalf("revise task shown: %+v", o)
	}
}

func TestInitialPlannerTaskPreexistingTargetAndHuman(t *testing.T) {
	f := newFx(t)
	f.emit(ago(4*time.Hour), "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "old"}})
	f.emit(ago(2*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "ask-x.plan", PlanID: "ask-x", Stage: "PLAN", Role: "planner"})
	if stage(f.build(), "planning").Count != 2 {
		t.Fatal("want old plan and planner task")
	}
	f.claim(ago(time.Hour), "ask-x.plan")
	f.submit(ago(time.Hour), "ask-x.plan")
	f.fail(ago(time.Hour), "ask-x.plan", 3)
	if got := stage(f.build(), "planning"); got.Count != 2 {
		t.Fatalf("after fail: %+v", got)
	}
	f.emit(ago(time.Minute), "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "ask-x.plan"}})
	o := f.build()
	if got := ids(stage(o, "needs_you")); len(got) != 1 || got[0] != "ask-x.plan" {
		t.Fatalf("needs_you %v", got)
	}
}

func TestPlanReviewTaskHidden(t *testing.T) {
	f := newFx(t)
	f.emit(ago(2*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "ask-x.review", PlanID: "ask-x", Stage: "PLAN_REVIEW", Role: "reviewer"})
	o := f.build()
	if stage(o, "planning").Count != 0 || stage(o, "blocked").Count != 0 {
		t.Fatalf("%+v", o)
	}
	f.claim(ago(time.Hour), "ask-x.review")
	f.emit(ago(30*time.Minute), "blocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "ask-x.review"}, ErrorCode: "NO_RESULT"})
	o = f.build()
	if stage(o, "planning").Count != 0 || stage(o, "blocked").Count != 0 {
		t.Fatalf("%+v", o)
	}
}

// stageFx: five tasks, each off the path after a different on-path status.
func stageFx(t *testing.T) *fx {
	t.Helper()
	f := newFx(t)
	f.queue(ago(5*time.Hour), "p.building", "")
	f.claim(ago(4*time.Hour), "p.building")
	f.emit(ago(3*time.Hour), "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.building"}})
	f.queue(ago(5*time.Hour), "p.verifying", "")
	f.claim(ago(4*time.Hour), "p.verifying")
	f.submit(ago(4*time.Hour), "p.verifying")
	f.fail(ago(3*time.Hour), "p.verifying", 3)
	f.queue(ago(5*time.Hour), "p.passed", "")
	f.claim(ago(4*time.Hour), "p.passed")
	f.submit(ago(4*time.Hour), "p.passed")
	f.pass(ago(3*time.Hour), "p.passed")
	f.emit(ago(2*time.Hour), "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.passed"}, ErrorCode: "PR_CONFLICT"})
	f.queue(ago(5*time.Hour), "p.queued", "")
	f.emit(ago(3*time.Hour), "blocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.queued"}, ErrorCode: "DEP"})
	f.emit(ago(5*time.Hour), "task_queued", eventlog.TaskRef{TaskID: "ask-x.plan", PlanID: "ask-x", Stage: "PLAN", Role: "planner"})
	f.claim(ago(4*time.Hour), "ask-x.plan")
	f.emit(ago(3*time.Hour), "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "ask-x.plan"}})
	return f
}

func itemByID(t *testing.T, b Bucket, id string) Item {
	t.Helper()
	for _, it := range b.Items {
		if it.ID == id {
			return it
		}
	}
	t.Fatalf("no item %s in %s: %+v", id, b.ID, b.Items)
	return Item{}
}

func TestOffPathStage(t *testing.T) {
	o := stageFx(t).build()
	for _, c := range []struct{ bucket, id, want string }{
		{"needs_you", "p.building", "building"},
		{"retrying", "p.verifying", "verifying"},
		{"needs_you", "p.passed", "passed"},
		{"blocked", "p.queued", "queued"},
		{"needs_you", "ask-x.plan", "planning"},
	} {
		if got := itemByID(t, stage(o, c.bucket), c.id).Stage; got != c.want {
			t.Errorf("%s %s: stage %q, want %q", c.bucket, c.id, got, c.want)
		}
	}
	for _, b := range o.Stages {
		for _, it := range b.Items {
			if it.Stage != "" {
				t.Errorf("stage bucket %s item %s has stage %q", b.ID, it.ID, it.Stage)
			}
		}
	}
}

func TestOffPathStageKeepsCounts(t *testing.T) {
	o := stageFx(t).build()
	want := map[string][2]int{ // bucket -> {count, task_count}
		"planning": {0, 0}, "queued": {0, 0}, "building": {0, 0}, "verifying": {0, 0}, "passed": {0, 0}, "released": {0, 0},
		"needs_you": {3, 3}, "retrying": {1, 1}, "blocked": {1, 1}, "cancelled": {0, 0},
	}
	for id, w := range want {
		b := stage(o, id)
		if b.Count != w[0] || b.TaskCount != w[1] {
			t.Errorf("%s: count %d task_count %d, want %v", id, b.Count, b.TaskCount, w)
		}
	}
}

func TestEffectItemTaskID(t *testing.T) {
	f := newFx(t)
	f.queue(ago(2*time.Hour), "p.t1", "")
	f.emit(ago(time.Hour), "effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: "p.t1"}, EffectID: "e1", Kind: "git.merge_pr"})
	f.emit(ago(time.Hour), "effect_proposed", eventlog.EffectData{EffectID: "e2", Kind: "notify.post"})
	o := f.build(Pending{ID: "effect:e1", What: "merge"}, Pending{ID: "effect:e2", What: "post"})
	ny := stage(o, "needs_you")
	if got := itemByID(t, ny, "effect:e1").TaskID; got != "p.t1" {
		t.Errorf("effect with task: TaskID %q, want p.t1", got)
	}
	if got := itemByID(t, ny, "effect:e2").TaskID; got != "" {
		t.Errorf("effect without task: TaskID %q, want empty", got)
	}
}

func TestOverviewJSONStageOmitted(t *testing.T) {
	o := stageFx(t).build()
	for _, it := range stage(o, "building").Items {
		raw, _ := json.Marshal(it)
		if strings.Contains(string(raw), `"stage"`) {
			t.Errorf("stage key present: %s", raw)
		}
	}
	raw, _ := json.Marshal(Item{ID: "x", Kind: "task"})
	if strings.Contains(string(raw), `"stage"`) {
		t.Errorf("stage key present on empty Stage: %s", raw)
	}
	raw, _ = json.Marshal(itemByID(t, stage(o, "needs_you"), "p.building"))
	if !strings.Contains(string(raw), `"stage":"building"`) {
		t.Errorf("stage key missing on off-path item: %s", raw)
	}
}

// A worker's question rides on its needs_you item, for the app's reply box; other blocks carry none.
func TestNeedsYouCarriesWorkerQuestion(t *testing.T) {
	f := newFx(t)
	t0 := now.Add(-time.Hour)
	f.queue(t0, "q", "")
	f.claim(t0, "q")
	f.emit(t0, "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "q"}, ErrorCode: board.QuestionCode, Message: "Which port?"})
	f.queue(t0, "x", "")
	f.claim(t0, "x")
	f.emit(t0, "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "x"}, ErrorCode: "NO_RESULT", Message: "no result"})
	got := map[string]Item{}
	for _, it := range stage(f.build(), "needs_you").Items {
		got[it.ID] = it
	}
	if q := got["q"]; q.ErrorCode != board.QuestionCode || q.Question != "Which port?" {
		t.Fatalf("q %+v", q)
	}
	if x := got["x"]; x.ErrorCode != "" || x.Question != "" {
		t.Fatalf("x %+v", x)
	}
}

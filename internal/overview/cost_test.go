package overview

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func TestCostNullWhenUnpricedAndJSONShape(t *testing.T) {
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	mk := func(seq uint64, typ string, d any) eventlog.Event {
		raw, _ := json.Marshal(d)
		return eventlog.Event{Seq: seq, Type: typ, TS: now.Add(-time.Hour), Data: raw}
	}
	evs := []eventlog.Event{
		mk(1, "task_queued", eventlog.TaskRef{TaskID: "t"}),
		mk(2, "claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t", RunID: "r"}}),
		mk(3, "run_usage", eventlog.UsageData{TaskID: "t", RunID: "r", Model: "x", UsageSource: "harness", InputTokens: 1}),
	}
	b := board.New()
	for _, e := range evs {
		if err := board.Apply(&b, e); err != nil {
			t.Fatal(err)
		}
	}
	ov := Build(Input{Board: b, Events: evs, Now: now})
	if ov.Cost.Today.USD != nil || ov.Cost.Today.UnpricedRuns != 1 || ov.Cost.Today.TotalRuns != 1 || ov.Cost.Today.UsageRuns != 1 || ov.Cost.Week.PriceTables == nil {
		t.Fatalf("%+v", ov.Cost)
	}
	raw, _ := json.Marshal(ov.Cost.Today)
	if string(raw) != `{"usd":null,"priced_runs":0,"unpriced_runs":1,"usage_runs":1,"total_runs":1,"price_tables":[]}` {
		t.Fatal(string(raw))
	}
}

func TestCostWindowsMidnightAndWeek(t *testing.T) {
	loc := time.FixedZone("", -8*3600)
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, loc)
	midnight := time.Date(2026, 11, 19, 0, 0, 0, 0, loc)
	cost := 1.0
	var evs []eventlog.Event
	b := board.New()
	add := func(typ string, ts time.Time, d any) {
		raw, _ := json.Marshal(d)
		e := eventlog.Event{Seq: uint64(len(evs) + 1), Type: typ, TS: ts, Data: raw}
		if err := board.Apply(&b, e); err != nil {
			t.Fatal(err)
		}
		evs = append(evs, e)
	}
	// Each run's window event is its run_usage ts.
	for i, at := range []time.Time{midnight.Add(-time.Second), midnight, now.Add(-7 * 24 * time.Hour).Add(-time.Second), now.Add(-7 * 24 * time.Hour)} {
		id := string(rune('a' + i))
		add("task_queued", at.Add(-time.Minute), eventlog.TaskRef{TaskID: id})
		add("claimed", at.Add(-time.Minute), eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: "r" + id}})
		add("run_usage", at, eventlog.UsageData{TaskID: id, RunID: "r" + id, Model: "m", UsageSource: "harness", CostUSD: &cost, PriceTable: "T"})
	}
	ov := Build(Input{Board: b, Events: evs, Now: now})
	// today: only the run at exactly midnight; week: all but the one 1s outside 7x24h and... midnight-1s is inside week.
	if ov.Cost.Today.PricedRuns != 1 || ov.Cost.Week.PricedRuns != 3 || ov.Cost.Week.TotalRuns != 3 {
		t.Fatalf("%+v", ov.Cost)
	}
	if ov.Cost.Today.USD == nil || *ov.Cost.Today.USD != 1 || *ov.Cost.Week.USD != 3 {
		t.Fatalf("%+v", ov.Cost)
	}
}

package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/cost"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

var costNow = time.Date(2026, 11, 19, 12, 0, 0, 0, time.FixedZone("", -8*3600))

type costEv struct {
	at   time.Time
	typ  string
	data any
}

func f64(v float64) *float64 { return &v }

func costSeed(t *testing.T, evs []costEv) string {
	t.Helper()
	dir := t.TempDir()
	s := store.Open(dir, store.Options{})
	t.Cleanup(func() { _ = s.Close(context.Background()) })
	for _, e := range evs {
		at := e.at
		if err := s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}, Now: func() time.Time { return at }}, func(tx *store.Tx) error {
			_, err := tx.Emit(e.typ, e.data)
			return err
		}); err != nil {
			t.Fatalf("%s: %v", e.typ, err)
		}
	}
	return dir
}

func ref(task, run string) eventlog.RunData {
	return eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: task, RunID: run}}
}

func queued(at time.Time, task, plan, role string) costEv {
	return costEv{at, "task_queued", eventlog.TaskRef{TaskID: task, PlanID: plan, Role: role}}
}

func claimed(at time.Time, task, run string) costEv { return costEv{at, "claimed", ref(task, run)} }

func usageEv(at time.Time, task, run, model, src string, cost *float64, in, out int64, table string) costEv {
	return costEv{at, "run_usage", eventlog.UsageData{TaskID: task, RunID: run, Model: model, ModelSource: "usage", InputTokens: in, OutputTokens: out,
		CacheReadTokens: 1, CacheWriteTokens: 2, CostUSD: cost, PriceTable: table, UsageSource: src}}
}

func runCost(t *testing.T, dir string, args ...string) (cost2 costJSON, human string, err error) {
	t.Helper()
	var out bytes.Buffer
	a := append([]string{"--dir", dir, "--now", costNow.Format(time.RFC3339)}, args...)
	err = Cost(a, &out, &bytes.Buffer{})
	if err == nil && strings.Contains(strings.Join(args, " "), "--json") {
		if e := json.Unmarshal(out.Bytes(), &cost2); e != nil {
			t.Fatal(e)
		}
	}
	return cost2, out.String(), err
}

func costFixture(t *testing.T) string {
	h := func(n float64) time.Time { return costNow.Add(-time.Duration(n * float64(time.Hour))) }
	return costSeed(t, []costEv{
		queued(h(100), "p1.a", "p1", "engineer"), queued(h(100), "p1.b", "p1", "reviewer"), queued(h(100), "p2.a", "p2", "engineer"),
		queued(h(100), "p2.b", "p2", "engineer"),
		claimed(h(99), "p1.a", "r1"), usageEv(h(98), "p1.a", "r1", "m-a", "harness", f64(1.5), 10, 20, "T1"), {h(97.5), "submitted", ref("p1.a", "r1")}, {h(97), "verified_pass", ref("p1.a", "r1")},
		claimed(h(96), "p1.b", "r2"), usageEv(h(95), "p1.b", "r2", "m-b", "result", f64(0), 1, 1, "T2"),
		claimed(h(30), "p2.a", "r3"), usageEv(h(29), "p2.a", "r3", "mystery", "harness", nil, 5, 5, ""),
		claimed(h(26), "p2.b", "r4"), {h(25.5), "submitted", ref("p2.b", "r4")}, {h(25), "verified_fail", ref("p2.b", "r4")}, // no run_usage: terminal only
		usageEv(h(24), "p2.b", "r4", "m-a", "none", nil, 0, 0, ""),
		{h(23), "requeued", ref("p2.b", "r4")}, claimed(h(3), "p2.b", "r5"), // in flight: counted nowhere
	})
}

func TestCostJSONShapeOrderAndCounters(t *testing.T) {
	r, _, err := runCost(t, costFixture(t), "--json")
	if err != nil {
		t.Fatal(err)
	}
	if r.From != nil || r.By != "plan" || r.To != "2026-11-19T12:00:00-08:00" {
		t.Fatalf("%+v", r)
	}
	if strings.Join(r.PriceTables, ",") != "T1,T2" {
		t.Fatalf("tables %v", r.PriceTables)
	}
	tot := r.Total
	if tot.CostUSD != 1.5 || tot.TotalRuns != 4 || tot.Runs != 4 || tot.UnpricedRuns != 2 || tot.UsageRuns != 3 || tot.InputTokens != 16 || tot.OutputTokens != 26 || tot.CacheReadTokens != 4 || tot.CacheWriteTokens != 8 {
		t.Fatalf("%+v", tot)
	}
	if len(r.Rows) != 2 || r.Rows[0].Key != "p1" || r.Rows[1].Key != "p2" {
		t.Fatalf("%+v", r.Rows)
	}
	for _, row := range append(r.Rows, cost.Row{Key: "total", Totals: tot}) {
		if row.Runs != row.PricedRuns()+row.UnpricedRuns || row.UsageRuns > row.Runs || row.Runs > row.TotalRuns {
			t.Fatalf("invariant %+v", row)
		}
	}
}

func TestCostByKeys(t *testing.T) {
	dir := costFixture(t)
	want := map[string][]string{"task": {"p1.a", "p1.b", "p2.a", "p2.b"}, "role": {"engineer", "reviewer"}, "model": {"m-a", "m-b", "mystery"}}
	for by, keys := range want {
		r, _, err := runCost(t, dir, "--json", "--by", by)
		if err != nil {
			t.Fatal(by, err)
		}
		got := []string{}
		for _, row := range r.Rows {
			got = append(got, row.Key)
		}
		if strings.Join(got, ",") != strings.Join(keys, ",") {
			t.Fatalf("%s: %v want %v", by, got, keys)
		}
	}
}

func TestCostPlanFilterAndModelUnknown(t *testing.T) {
	r, _, err := runCost(t, costFixture(t), "--json", "--plan", "p2", "--by", "model")
	if err != nil {
		t.Fatal(err)
	}
	// r4 has usage source none with model m-a; r3 is mystery (unpriced).
	if r.Total.TotalRuns != 2 || r.Total.UsageRuns != 1 {
		t.Fatalf("%+v", r.Total)
	}
	dir := costSeed(t, []costEv{queued(costNow.Add(-5*time.Hour), "x.a", "x", "engineer"), claimed(costNow.Add(-4*time.Hour), "x.a", "r1"), {costNow.Add(-3 * time.Hour), "result_invalid", ref("x.a", "r1")}})
	r, _, _ = runCost(t, dir, "--json", "--by", "model")
	if len(r.Rows) != 1 || r.Rows[0].Key != "unknown" || r.Rows[0].TotalRuns != 1 || r.Rows[0].Runs != 0 {
		t.Fatalf("%+v", r.Rows)
	}
}

func TestCostSinceGrammar(t *testing.T) {
	dir := costFixture(t)
	total := func(since string) int {
		r, _, err := runCost(t, dir, "--json", "--since", since)
		if err != nil {
			t.Fatalf("%s: %v", since, err)
		}
		if r.From == nil {
			t.Fatal("from nil")
		}
		return r.Total.TotalRuns
	}
	if n := total("2026-11-19"); n != 0 {
		t.Fatalf("today %d", n) // all events are before local midnight (h(24) = 11-18 12:00)
	}
	if n := total("2026-11-18"); n != 2 { // r3 (h29 = 11-18 07:00) and r4 (h25 = 11-18 11:00)
		t.Fatalf("11-18 %d", n)
	}
	r, _, _ := runCost(t, dir, "--json", "--since", "2026-11-18")
	if *r.From != "2026-11-18T00:00:00-08:00" {
		t.Fatal(*r.From)
	}
	if total("3d") != 2 || total("12h") != 0 || total("48h") != 2 || total("7d") != 4 {
		t.Fatal("relative windows")
	}
	for _, bad := range []string{"yesterday", "3w", "d", "-1d", "2026-13-01", ""} {
		if bad == "" {
			continue
		}
		if _, _, err := runCost(t, dir, "--since", bad); efkerrCode(err) != "USAGE" {
			t.Fatalf("%q: %v", bad, err)
		}
	}
	if _, _, err := runCost(t, dir, "--to", "2026-11-19"); efkerrCode(err) != "USAGE" {
		t.Fatal("--to must be USAGE")
	}
	if _, _, err := runCost(t, dir, "--by", "bogus"); efkerrCode(err) != "USAGE" {
		t.Fatal("--by bogus")
	}
}

func efkerrCode(err error) string {
	var e *efkerr.Error
	if err != nil && asErr(err, &e) {
		return e.Code
	}
	return ""
}

func TestCostWindowByFirstEventAndHuman(t *testing.T) {
	at := func(h int) time.Time { return costNow.Add(-time.Duration(h) * time.Hour) }
	// terminal at 30h ago, run_usage at 2h ago: windowed by the terminal event (first).
	dir := costSeed(t, []costEv{queued(at(40), "x.a", "x", "engineer"), claimed(at(39), "x.a", "r1"),
		{at(30), "result_invalid", ref("x.a", "r1")}, usageEv(at(2), "x.a", "r1", "m", "harness", f64(0.1234567), 1, 1, "T1")})
	r, _, _ := runCost(t, dir, "--json", "--since", "12h")
	if r.Total.TotalRuns != 0 {
		t.Fatalf("%+v", r.Total)
	}
	r, _, _ = runCost(t, dir, "--json", "--since", "2d")
	if r.Total.TotalRuns != 1 || r.Total.Runs != 1 {
		t.Fatalf("%+v", r.Total)
	}
	_, human, err := runCost(t, dir)
	if err != nil || !strings.Contains(human, "$0.123457 est.") || !strings.Contains(human, "usage recorded for 1/1 runs") || !strings.Contains(human, "T1") {
		t.Fatalf("%v\n%s", err, human)
	}
}

func TestCostEveryTerminalTypeClosesRun(t *testing.T) {
	at := func(h int) time.Time { return costNow.Add(-time.Duration(h) * time.Hour) }
	var evs []costEv
	for i, typ := range []string{"verified_pass", "verified_fail", "result_invalid", "claim_expired", "blocked_human", "blocked", "task_cancelled"} {
		id := "t" + string(rune('a'+i))
		evs = append(evs, queued(at(50), id, "p", "engineer"), claimed(at(49), id, "r"+id))
		if strings.HasPrefix(typ, "verified") {
			evs = append(evs, costEv{at(48), "submitted", ref(id, "r"+id)})
		}
		evs = append(evs, costEv{at(47), typ, ref(id, "r"+id)})
	}
	r, _, err := runCost(t, costSeed(t, evs), "--json")
	if err != nil {
		t.Fatal(err)
	}
	if r.Total.TotalRuns != 7 || r.Total.Runs != 0 || r.Total.UsageRuns != 0 {
		t.Fatalf("%+v", r.Total)
	}
}

// AC-7: the real FSStore TTL sweep emits claim_expired without a run_id.
func TestCostTTLSweepClosesRun(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	now := costNow.Add(-10 * time.Hour)
	clock := func() time.Time { return now }
	s := store.Open(dir, store.Options{ClaimTTL: time.Minute})
	defer func() { _ = s.Close(ctx) }()
	meta := store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}, Now: clock}
	emit := func(typ string, d any) {
		if err := s.Mutate(ctx, meta, func(tx *store.Tx) error { _, err := tx.Emit(typ, d); return err }); err != nil {
			t.Fatal(typ, err)
		}
	}
	emit("task_queued", eventlog.TaskRef{TaskID: "x.a", PlanID: "x", Role: "engineer"})
	emit("claimed", ref("x.a", "r1"))
	now = now.Add(5 * time.Minute)
	emit("task_queued", eventlog.TaskRef{TaskID: "x.b", PlanID: "x", Role: "engineer"}) // Mutate start sweeps r1
	var sawEmpty bool
	_ = s.Tail(ctx, 0, func(ev eventlog.Event) error {
		var d eventlog.RunData
		_ = json.Unmarshal(ev.Data, &d)
		sawEmpty = sawEmpty || (ev.Type == "claim_expired" && d.RunID == "")
		return nil
	})
	if !sawEmpty {
		t.Fatal("expected claim_expired without run_id")
	}
	// A second claim on the same task after expiry is a distinct, still-open run (in neither count).
	emit("claimed", ref("x.a", "r2"))
	r, _, err := runCost(t, dir, "--json")
	if err != nil || r.Total.TotalRuns != 1 {
		t.Fatalf("%+v %v", r.Total, err)
	}
	// sweep.go WORKER_GONE (with run_id) likewise closes its run.
	emit("claim_expired", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "x.a", RunID: "r2"}, ErrorCode: "WORKER_GONE"})
	r, _, _ = runCost(t, dir, "--json")
	if r.Total.TotalRuns != 2 {
		t.Fatalf("%+v", r.Total)
	}
}

func asErr(err error, target **efkerr.Error) bool { return errors.As(err, target) }

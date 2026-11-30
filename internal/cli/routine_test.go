package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func routineSetup(t *testing.T) *effect.Registry {
	t.Helper()
	reg, _ := daemonSetup(t, "AUTO")
	Register("routine", Routine(reg))
	Register("board", Board)
	t.Setenv("TZ", "America/Los_Angeles")
	return reg
}

func routineFile(id, sched, extra string) string {
	return "id: " + id + "\nschedule: \"" + sched + "\"\ntier: AUTO\n" + extra + "tasks:\n  - {id: a, role: engineer, description: do a}\n  - {id: b, role: engineer, description: do b, depends_on: [a]}\n"
}

func addRoutine(t *testing.T, body string) string {
	t.Helper()
	routineStdin = strings.NewReader(body)
	c, out, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "routine", "add", "-")
	if c != 0 {
		t.Fatalf("add: %s", e)
	}
	return out
}

func approveRoutine(t *testing.T, id string) {
	t.Helper()
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "routine", "approve", id, "--confirm", token(t, "routine:"+id)); c != 0 {
		t.Fatalf("approve: %s", e)
	}
}

func routineBoard(t *testing.T) board.Board {
	t.Helper()
	s := store.Open(".factory", store.Options{})
	b, err := s.Board(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func evCount(t *testing.T) int {
	t.Helper()
	b, err := os.ReadFile(".factory/events.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	return bytes.Count(b, []byte("\n"))
}

func newDaemon(t *testing.T, reg *effect.Registry, now *time.Time, st store.Store) (*daemon, *config.Config) {
	t.Helper()
	d := &daemon{e: &cfgEnv{reg: reg, dir: ".factory"}, reg: reg, out: &bytes.Buffer{}, skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{},
		now: func() time.Time { return *now }, rstore: st}
	waitRuns(t, d)
	_, applied, _, err := d.e.load(context.Background())
	if err != nil || applied == nil {
		t.Fatal(err)
	}
	return d, applied
}

func TestRoutineAddPendingZoneAndErrors(t *testing.T) {
	routineSetup(t)
	addRoutine(t, routineFile("r1", "0 9 * * 1", ""))
	b := routineBoard(t)
	if r := b.Routines["r1"]; r == nil || r.Status != "draft" || r.Timezone != "America/Los_Angeles" || len(b.Plans) != 1 {
		t.Fatalf("%+v plans=%d", r, len(b.Plans))
	}
	_, out, _ := run(t, map[string]string{"EFK_RUN_ID": unset}, "pending")
	if !strings.Contains(out, `"routine:r1"`) || !strings.Contains(out, `"task_count":2`) || !strings.Contains(out, `"tier":"AUTO"`) ||
		!strings.Contains(out, "approve routine r1 (Every Monday at 09:00, America/Los_Angeles,") {
		t.Fatal(out)
	}
	addRoutine(t, routineFile("wd", "30 8 * * 1-5", ""))
	_, out, _ = run(t, map[string]string{"EFK_RUN_ID": unset}, "pending")
	if !strings.Contains(out, "approve routine wd (Every weekday (Mon–Fri) at 08:30, America/Los_Angeles,") {
		t.Fatal(out)
	}
	n := evCount(t)
	for _, tc := range []struct{ body, code string }{
		{routineFile("r1", "0 9 * * 1", ""), "ROUTINE_EXISTS"},
		{routineFile("r2", "bad", ""), "SCHEDULE_INVALID"},
		{routineFile("r2", "0 9 * * 1", "timezone: Local\n"), "SCHEDULE_INVALID"},
		{routineFile("r2", "0 9 * * 1", "timezone: Mars/Base\n"), "SCHEDULE_INVALID"},
		{strings.ReplaceAll(routineFile("r2", "0 9 * * 1", ""), "role: engineer", "role: ghost"), "ROUTINE_INVALID"},
		{strings.ReplaceAll(routineFile("r2", "0 9 * * 1", ""), "[a]", "[p.a]"), "ROUTINE_INVALID"},
	} {
		routineStdin = strings.NewReader(tc.body)
		c, _, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "routine", "add", "-")
		if c == 0 || !strings.Contains(e, tc.code) {
			t.Errorf("%s: %d %s", tc.code, c, e)
		}
	}
	if evCount(t) != n {
		t.Fatal("a refused add wrote events")
	}
	if c, _, e := run(t, nil, "routine", "approve", "r1", "--confirm", "x", "--via", "app"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") && !strings.Contains(e, "APPROVAL") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestRoutineWorkerAndToken(t *testing.T) {
	routineSetup(t)
	addRoutine(t, routineFile("r1", "0 9 * * 1", ""))
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": "x"}, "routine", "approve", "r1", "--confirm", "x"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "routine", "approve", "r1", "--confirm", "deadbeef"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("%d %s", c, e)
	}
	approveRoutine(t, "r1")
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": "x"}, "routine", "pause", "r1"); c != 0 {
		t.Fatalf("worker pause: %s", e)
	}
	if routineBoard(t).Routines["r1"].Status != "paused" {
		t.Fatal("not paused")
	}
}

func TestRoutinePreviewListShow(t *testing.T) {
	routineSetup(t)
	c, out, e := run(t, nil, "routine", "preview", "--schedule", "0 9 * * 1", "--timezone", "America/Los_Angeles", "--json")
	var pv struct {
		Text string
		Next []string
	}
	if c != 0 || json.Unmarshal([]byte(out), &pv) != nil || pv.Text != "Every Monday at 09:00" || len(pv.Next) != 3 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	c, out, e = run(t, nil, "routine", "preview", "--schedule", "30 8 * * 1-5", "--timezone", "America/New_York", "--json")
	if c != 0 || json.Unmarshal([]byte(out), &pv) != nil || pv.Text != "Every weekday (Mon–Fri) at 08:30" || len(pv.Next) != 3 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	// */31 leaves the day unrestricted: it fires daily, so the text stays raw.
	c, out, e = run(t, nil, "routine", "preview", "--schedule", "0 9 */31 * *", "--timezone", "UTC", "--json")
	if c != 0 || json.Unmarshal([]byte(out), &pv) != nil || pv.Text != "0 9 */31 * *" || len(pv.Next) != 3 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	d0, err0 := time.Parse(time.RFC3339, pv.Next[0])
	d1, err1 := time.Parse(time.RFC3339, pv.Next[1])
	if err0 != nil || err1 != nil || d1.Sub(d0) != 24*time.Hour {
		t.Fatalf("*/31 should fire daily: %v", pv.Next)
	}
	if c, _, e := run(t, nil, "routine", "preview", "--schedule", "x"); c == 0 || !strings.Contains(e, "SCHEDULE_INVALID") {
		t.Fatal(e)
	}
	addRoutine(t, routineFile("b", "0 9 * * 1", ""))
	addRoutine(t, routineFile("a", "0 9 * * 1", "title: Morning scan\ncontext: |\n  Workflow scan.\n"))
	_, out, _ = run(t, nil, "routine", "list", "--json")
	var l []map[string]any
	if json.Unmarshal([]byte(out), &l) != nil || len(l) != 2 || l[0]["id"] != "a" || l[0]["last_run_status"] != nil || l[0]["next_unix"] != nil {
		t.Fatal(out)
	}
	if strings.Contains(out, `"title"`) || strings.Contains(out, `"context"`) {
		t.Fatal("list shows title or context:", out)
	}
	_, out, _ = run(t, nil, "routine", "show", "a", "--json")
	if !strings.Contains(out, `"tasks"`) || !strings.Contains(out, `"title":"Morning scan"`) || !strings.Contains(out, `"context":"Workflow scan.\n"`) {
		t.Fatal(out)
	}
	if _, out, _ = run(t, nil, "routine", "show", "b", "--json"); strings.Contains(out, `"title"`) || strings.Contains(out, `"context"`) {
		t.Fatal(out)
	}
	if c, _, e := run(t, nil, "routine", "show", "zz", "--json"); c == 0 || !strings.Contains(e, "ROUTINE_NOT_FOUND") {
		t.Fatal(e)
	}
	_, bo, _ := run(t, nil, "board")
	if !strings.Contains(bo, `"routines"`) {
		t.Fatal(bo)
	}
}

func TestBoardWithoutRoutinesHasNoKey(t *testing.T) {
	routineSetup(t)
	if _, bo, _ := run(t, nil, "board"); strings.Contains(bo, "routines") {
		t.Fatal(bo)
	}
}

func fired(b board.Board) int {
	n := 0
	for _, p := range b.Plans {
		if strings.Contains(p.PlanID, "-2026") {
			n++
		}
	}
	return n
}

func TestRoutinesFireIndependentlyOnceAndCollapse(t *testing.T) {
	reg := routineSetup(t)
	for _, id := range []string{"c", "a", "b"} {
		addRoutine(t, routineFile(id, "0 9 * * 1", ""))
	}
	for _, id := range []string{"c", "a", "b"} {
		approveRoutine(t, id)
	}
	ctx := context.Background()
	// Approval happened "now" (real clock); clock is set far after: many Mondays missed.
	now := time.Now().UTC().AddDate(0, 0, 30)
	d, applied := newDaemon(t, reg, &now, nil)
	if err := d.fireRoutines(ctx, applied); err != nil {
		t.Fatal(err)
	}
	b := routineBoard(t)
	if fired(b) != 3 {
		t.Fatalf("want 3 plans, got %d", fired(b))
	}
	for id, r := range b.Routines {
		pl := b.Plans[r.LastPlanID]
		if pl == nil || pl.Status != "approved" || !strings.HasPrefix(r.LastPlanID, id+"-") || b.Tasks[r.LastPlanID+".a"] == nil || b.Tasks[r.LastPlanID+".b"] == nil {
			t.Fatalf("%s: %+v", id, r)
		}
	}
	n := evCount(t)
	if err := d.fireRoutines(ctx, applied); err != nil {
		t.Fatal(err)
	}
	d2, _ := newDaemon(t, reg, &now, nil)
	if err := d2.fireRoutines(ctx, applied); err != nil || evCount(t) != n {
		t.Fatalf("double fire: %v %d != %d", err, evCount(t), n)
	}
	// Next slot while a task of the last plan is still queued: skip.
	now = now.AddDate(0, 0, 8)
	if err := d.fireRoutines(ctx, applied); err != nil {
		t.Fatal(err)
	}
	r := routineBoard(t).Routines["a"]
	if r.LastSkipReason != "previous run active" || r.SkipDueUnix == 0 {
		t.Fatalf("%+v", r)
	}
	if _, out, _ := run(t, nil, "routine", "list", "--json"); !strings.Contains(out, `"last_skip_reason":"previous run active"`) || !strings.Contains(out, `"last_run_status":"running"`) {
		t.Fatal(out)
	}
}

func TestRoutineDraftPausedKillswitchNeverFire(t *testing.T) {
	reg := routineSetup(t)
	addRoutine(t, routineFile("a", "* * * * *", ""))
	now := time.Now().UTC().Add(time.Hour)
	d, applied := newDaemon(t, reg, &now, nil)
	if err := d.fireRoutines(context.Background(), applied); err != nil || fired(routineBoard(t)) != 0 {
		t.Fatal("draft fired")
	}
	approveRoutine(t, "a")
	if c, _, e := run(t, nil, "routine", "pause", "a"); c != 0 {
		t.Fatal(e)
	}
	if err := d.fireRoutines(context.Background(), applied); err != nil || fired(routineBoard(t)) != 0 {
		t.Fatal("paused fired")
	}
}

func TestRoutineEditKeepsHistory(t *testing.T) {
	reg := routineSetup(t)
	addRoutine(t, routineFile("a", "0 9 * * 1", ""))
	approveRoutine(t, "a")
	now := time.Now().UTC().AddDate(0, 0, 10)
	d, applied := newDaemon(t, reg, &now, nil)
	if err := d.fireRoutines(context.Background(), applied); err != nil {
		t.Fatal(err)
	}
	before := *routineBoard(t).Routines["a"]
	routineStdin = strings.NewReader(routineFile("a", "0 10 * * 1", ""))
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "routine", "edit", "a", "-"); c != 0 {
		t.Fatal(e)
	}
	r := routineBoard(t).Routines["a"]
	if r.Status != "draft" || r.SHA256 == before.SHA256 || r.LastDueUnix != before.LastDueUnix || r.LastPlanID != before.LastPlanID {
		t.Fatalf("%+v vs %+v", r, before)
	}
	routineStdin = strings.NewReader(routineFile("zz", "0 10 * * 1", ""))
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "routine", "edit", "a", "-"); c == 0 || !strings.Contains(e, "ROUTINE_INVALID") {
		t.Fatal(e)
	}
	approveRoutine(t, "a")
	r = routineBoard(t).Routines["a"]
	if r.Status != "approved" || r.LastDueUnix != before.LastDueUnix || r.LastPlanID != before.LastPlanID || r.CursorUnix == 0 {
		t.Fatalf("%+v", r)
	}
}

func TestRoutinePlanIDCollision(t *testing.T) {
	reg := routineSetup(t)
	addRoutine(t, routineFile("a", "0 9 * * 1", ""))
	approveRoutine(t, "a")
	now := time.Now().UTC().AddDate(0, 0, 10)
	d, applied := newDaemon(t, reg, &now, nil)
	r := routineBoard(t).Routines["a"]
	sc := mustLatest(t, r, now)
	id := "a-" + sc.Format("20060102T1504")
	if err := os.WriteFile("h.yaml", []byte("id: "+id+"\ntasks:\n  - {id: z, role: engineer}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// A human draft with the generated id (a plan review role is absent, so add approves; use the store to make a draft).
	s := store.Open(".factory", store.Options{})
	_ = s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "h"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}, PlanSHA256: "00"})
		return err
	})
	if err := d.fireRoutines(context.Background(), applied); err != nil {
		t.Fatal(err)
	}
	b := routineBoard(t)
	if b.Plans[id].Status != "draft" || b.Tasks[id+".a"] != nil || b.Routines["a"].SkipDueUnix != sc.Unix() || b.Routines["a"].LastDueUnix != 0 {
		t.Fatalf("%+v %+v", b.Plans[id], b.Routines["a"])
	}
}

func mustLatest(t *testing.T, r *board.Routine, now time.Time) time.Time {
	t.Helper()
	// Monday 09:00 America/Los_Angeles latest before now and after cursor.
	loc, _ := time.LoadLocation(r.Timezone)
	for d := now.In(loc); ; d = d.AddDate(0, 0, -1) { // local calendar day; Truncate(24h) is UTC-based
		c := time.Date(d.Year(), d.Month(), d.Day(), 9, 0, 0, 0, loc)
		if c.Weekday() == time.Monday && c.Before(now) {
			return c.UTC()
		}
	}
}

// failAfter wraps a store and fails the Mutate that follows n successful ones, once.
type failAfter struct {
	store.Store
	n     int
	armed bool
}

func (f *failAfter) Mutate(ctx context.Context, m store.Meta, fn func(*store.Tx) error) error {
	if f.armed && f.n == 0 {
		f.armed = false
		return errors.New("injected store failure")
	}
	if f.armed {
		f.n--
	}
	return f.Store.Mutate(ctx, m, fn)
}

func TestRoutineFiringIsCrashSafe(t *testing.T) {
	// steps: plan_added(0), plan_approved(1), task a(2), task b(3), fired(4)
	for fail := 0; fail < 5; fail++ {
		reg := routineSetup(t)
		addRoutine(t, routineFile("a", "0 9 * * 1", ""))
		approveRoutine(t, "a")
		now := time.Now().UTC().AddDate(0, 0, 10)
		real := store.Open(".factory", store.Options{})
		w := &failAfter{Store: real, n: fail, armed: true}
		d, applied := newDaemon(t, reg, &now, w)
		if err := d.fireRoutines(context.Background(), applied); err == nil {
			t.Fatalf("fail=%d: no error", fail)
		}
		if err := d.fireRoutines(context.Background(), applied); err != nil {
			t.Fatalf("fail=%d: %v", fail, err)
		}
		b := routineBoard(t)
		r := b.Routines["a"]
		if r.LastPlanID == "" || b.Plans[r.LastPlanID].Status != "approved" || b.Tasks[r.LastPlanID+".a"] == nil || b.Tasks[r.LastPlanID+".b"] == nil {
			t.Fatalf("fail=%d: %+v", fail, r)
		}
		n := evCount(t)
		if err := d.fireRoutines(context.Background(), applied); err != nil || evCount(t) != n {
			t.Fatalf("fail=%d: third tick wrote", fail)
		}
		nf, nq := 0, 0
		_ = real.Tail(context.Background(), 0, func(e eventlog.Event) error {
			if e.Type == "schedule_fired" {
				nf++
			}
			if e.Type == "task_queued" && strings.HasPrefix(string(e.Data), `{"plan_id":"`+r.LastPlanID) {
				nq++
			}
			return nil
		})
		if nf != 1 || nq != 2 {
			t.Fatalf("fail=%d: fired=%d queued=%d", fail, nf, nq)
		}
	}
}

// AC-6: a routine's title and context reach the plan each firing queues.
func TestRoutineTitleContextReachFiredPlan(t *testing.T) {
	reg := routineSetup(t)
	Register("plan", Plan(reg))
	addRoutine(t, routineFile("a", "0 9 * * 1", "title: T\ncontext: C\n"))
	approveRoutine(t, "a")
	now := time.Now().UTC().AddDate(0, 0, 10)
	d, applied := newDaemon(t, reg, &now, nil)
	if err := d.fireRoutines(context.Background(), applied); err != nil {
		t.Fatal(err)
	}
	id := routineBoard(t).Routines["a"].LastPlanID
	c, out, e := run(t, nil, "plan", "show", id)
	var res struct {
		Title string
		Plan  struct{ ID, Title, Context string }
	}
	if c != 0 || json.Unmarshal([]byte(out), &res) != nil || res.Title != "T" || res.Plan.ID != id || res.Plan.Title != "T" || res.Plan.Context != "C" {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

package cli

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// Autonomy is chosen when a human approves a plan (efk plan approve --autonomous), never when a
// request is sent. Grants an older efk recorded at ask time still fold but are never honoured.

func eventCount(t *testing.T) int {
	t.Helper()
	n := 0
	_ = eventlog.ReadFrom(context.Background(), ".factory/events.jsonl", 0, "", 0, func(eventlog.Event, int64) error { n++; return nil })
	return n
}

// legacyEmit appends events in one write the way an older efk did, as a human actor.
func legacyEmit(t *testing.T, emit func(tx *store.Tx) error) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "legacy-efk"}}, emit); err != nil {
		t.Fatal(err)
	}
}

// legacyPlanBlob stores p's canonical JSON the way plan add and ingest do and returns its sha256.
func legacyPlanBlob(t *testing.T, p plan.Plan) string {
	t.Helper()
	canon, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	sha, err := (&cfgEnv{dir: ".factory"}).blobs().Put(canon)
	if err != nil {
		t.Fatal(err)
	}
	return sha
}

// legacyGrantedAsk writes what an older `efk ask "add a hello file" --id hello --autonomous
// --up-to irreversible --confirm <token> --via app` wrote: plan ask-hello carrying the request
// grant, approved, with its planner task queued.
func legacyGrantedAsk(t *testing.T) {
	t.Helper()
	p := plan.Plan{ID: "ask-hello", Title: "add a hello file", Tasks: []plan.Task{{ID: "plan", Role: "planner", Description: "Plan this request: add a hello file"}}}
	sha := legacyPlanBlob(t, p)
	legacyEmit(t, func(tx *store.Tx) error {
		ref := eventlog.TaskRef{PlanID: p.ID}
		grant := &eventlog.RequestGrant{Ceiling: "irreversible", ApprovalSHA256: "legacy", Approval: eventlog.Approval{ApprovedVia: "app", Confirm: "legacy00"}}
		if _, err := tx.Emit("plan_added", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha, Grant: grant}); err != nil {
			return err
		}
		if _, err := tx.Emit("plan_approved", eventlog.PlanData{TaskRef: ref, PlanSHA256: sha, ApprovedVia: "plan_add"}); err != nil {
			return err
		}
		_, err := tx.Emit("task_queued", planTaskRef(p, p.Tasks[0], "PLAN"))
		return err
	})
}

// legacyGrantedDraft writes what an older ingest wrote for that ask: draft plan hello carrying the
// grant copied from ask-hello, with its review queued. The planner task is cancelled so the daemon
// does not plan again.
func legacyGrantedDraft(t *testing.T) {
	t.Helper()
	legacyGrantedAsk(t)
	p := plan.Plan{ID: "hello", Tasks: []plan.Task{{ID: "a", Role: "engineer", Description: "Create out.txt."}}}
	sha := legacyPlanBlob(t, p)
	legacyEmit(t, func(tx *store.Tx) error {
		if _, err := tx.Emit("plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "hello"}, PlanSHA256: sha,
			Reason: "planner:ask-hello.plan", Grant: &eventlog.RequestGrant{Ceiling: "irreversible"}}); err != nil {
			return err
		}
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{PlanID: "hello", TaskID: reviewTaskID("hello"), Role: "plan_reviewer", Stage: "PLAN_REVIEW"}); err != nil {
			return err
		}
		_, err := tx.Emit("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "ask-hello.plan", PlanID: "ask-hello"}})
		return err
	})
}

// wantPlainApproval approves plan hello without --autonomous and checks nothing became autonomous.
func wantPlainApproval(t *testing.T) {
	t.Helper()
	if c, out, e := run(t, nil, "plan", "approve", "hello", "--confirm", token(t, "plan:hello")); c != 0 {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	if tk := b.Tasks["hello.a"]; tk == nil || tk.AutoApprove.Enabled {
		t.Fatalf("a plain approval turned auto-approve on: %+v", tk)
	}
	if b.Plans["hello"].Autonomous {
		t.Fatal("a plain approval marked the plan autonomous")
	}
}

// AC-1: the planner is told a human approves its plan. That the plan then waits in efk pending
// after a PASS review is pinned by the existing TestAskPlanReviewedNotApproved (planreview_gate_test.go).
func TestAskCapsuleSaysAHumanApproves(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 || strings.Contains(out, "token") {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	if d := taskDescription(b, (&cfgEnv{dir: ".factory"}).blobs(), b.Tasks["ask-hello.plan"]); !strings.Contains(d, "A human approves the plan before any of its tasks run.") {
		t.Fatal(d)
	}
}

// AC-1, AC-3: an autonomous ask recorded by an older efk no longer lets the review approve its plan.
func TestLegacyGrantedAskWaitsForHuman(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	legacyGrantedAsk(t)
	daemonTicks(t, 5)
	b := boardOf(t)
	p := b.Plans["hello"]
	if p == nil || p.Status != "reviewed" || countTasks(b, "hello") != 0 {
		t.Fatalf("the review approved a request's plan: %+v", p)
	}
	if p.RequestGrant != nil {
		t.Fatalf("ingest copied a legacy grant: %+v", p.RequestGrant)
	}
	wantPlainApproval(t)
}

// AC-1, AC-3: a plan that already carries a copied legacy grant also waits; a plain approval grants nothing.
func TestLegacyGrantedDraftWaitsForHuman(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	legacyGrantedDraft(t)
	daemonTicks(t, 5)
	b := boardOf(t)
	if p := b.Plans["hello"]; p == nil || p.Status != "reviewed" || countTasks(b, "hello") != 0 {
		t.Fatalf("the review approved a granted plan: %+v", p)
	}
	if _, out, _ := run(t, nil, "plan", "show", "hello"); strings.Contains(out, "autonomous_request") {
		t.Fatalf("plan show still reports the legacy grant: %s", out)
	}
	wantPlainApproval(t)
}

// reviewedPlan leaves request plan hello reviewed (PASS) and waiting for the human. planner, when
// set, replaces the fake planner harness before the request is sent.
func reviewedPlan(t *testing.T, planner string) {
	t.Helper()
	reviewerSetup(t, passJSON, "")
	if planner != "" {
		_ = os.WriteFile("planner.sh", []byte(planner), 0o755)
	}
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 5)
	if p := boardOf(t).Plans["hello"]; p == nil || p.Status != "reviewed" {
		t.Fatalf("%+v", p)
	}
}

// twoTaskPlanner writes plan hello with tasks a and b, b depending on a.
const twoTaskPlanner = `#!/bin/sh
printf 'id: hello
## a: Write out.txt
Create out.txt.
## b: Check out.txt
depends_on: a
Check that out.txt exists.
' > "$1/plan.md"
echo '{"summary":"planned","artifacts":["plan.md"]}' > "$2/result.json"
`

// autoPreview runs `efk plan approve hello --autonomous <args>` without --confirm and decodes it.
func autoPreview(t *testing.T, args ...string) map[string]any {
	t.Helper()
	c, out, e := run(t, map[string]string{"EFK_RUN_ID": unset}, append([]string{"plan", "approve", "hello", "--autonomous"}, args...)...)
	if c != 0 {
		t.Fatalf("preview %v: %d %s", args, c, e)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(out), &m); err != nil {
		t.Fatal(err, out)
	}
	return m
}

func TestPlanApproveAutonomousPreview(t *testing.T) { // AC-4
	reviewedPlan(t, "")
	before := eventCount(t)
	m := autoPreview(t)
	tok, _ := m["token"].(string)
	what, _ := m["what"].(string)
	if m["plan_id"] != "hello" || m["ceiling"] != "reversible" || tok == "" || tok == m["plan_token"] ||
		m["plan_token"] != token(t, "plan:hello") || !strings.Contains(what, "run it autonomously") {
		t.Fatalf("%v", m)
	}
	for _, k := range []string{"self_approve_applied", "kinds_forced_false", "next"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("missing %s: %v", k, m)
		}
	}
	if ir := autoPreview(t, "--up-to", "irreversible", "--via", "app"); ir["ceiling"] != "irreversible" || ir["token"] == tok || ir["plan_token"] != m["plan_token"] {
		t.Fatalf("the token must bind the ceiling: %v", ir)
	}
	if eventCount(t) != before {
		t.Fatal("a preview wrote events")
	}
}

func TestPlanApproveAutonomousGrantsEveryTask(t *testing.T) { // AC-5
	reviewedPlan(t, twoTaskPlanner)
	tok := autoPreview(t, "--up-to", "irreversible")["token"].(string)
	c, out, e := run(t, nil, "plan", "approve", "hello", "--autonomous", "--up-to", "irreversible", "--confirm", tok, "--via", "app")
	if c != 0 || !strings.Contains(out, `"auto_approve_ceiling":"irreversible"`) || !strings.Contains(out, "hello.a") || !strings.Contains(out, "hello.b") {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	if p := b.Plans["hello"]; p.Status != "approved" || p.Autonomous {
		t.Fatalf("%+v", p)
	}
	for _, id := range []string{"hello.a", "hello.b"} {
		if tk := b.Tasks[id]; tk == nil || !tk.AutoApprove.Enabled || tk.AutoApprove.Ceiling != "irreversible" {
			t.Fatalf("%s: %+v", id, tk)
		}
	}
	tk := b.Tasks["hello.a"]
	via, grants := "", map[string]string{}
	_ = eventlog.ReadFrom(context.Background(), ".factory/events.jsonl", 0, "", 0, func(ev eventlog.Event, _ int64) error {
		switch ev.Type {
		case "plan_approved":
			var d eventlog.PlanData
			if json.Unmarshal(ev.Data, &d) == nil && d.PlanID == "hello" {
				via = d.ApprovedVia
			}
		case "task_auto_approve_set":
			var d eventlog.AutoApproveData
			if json.Unmarshal(ev.Data, &d) == nil {
				grants[d.TaskID] = d.ApprovedVia + ":" + d.Confirm + ":" + d.Ceiling + ":" + ev.Actor.Kind
			}
		}
		return nil
	})
	want := "app:" + tok + ":irreversible:human"
	if via != "app" || len(grants) != 2 || grants["hello.a"] != want || grants["hello.b"] != want {
		t.Fatalf("plan_approved via %q, grants %v", via, grants)
	}
	cs := store.Open(".factory", store.Options{})
	defer func() { _ = cs.Close(context.Background()) }()
	applied, _, _ := config.Applied(context.Background(), cs, (&cfgEnv{dir: ".factory"}).blobs())
	ov := config.TaskOverride{Enabled: tk.AutoApprove.Enabled, Ceiling: tk.AutoApprove.Ceiling}
	if ok, reason := config.SelfApproveDecision(applied, "k", "irreversible", ov); !ok || reason != config.SelfApproveReasonTaskOverride {
		t.Fatalf("%v %s", ok, reason)
	}
	if ok, _ := config.SelfApproveDecision(applied, "k", "financial", ov); ok {
		t.Fatal("above the ceiling allowed")
	}
}

func TestPlanApproveAutonomousFinancial(t *testing.T) { // AC-5
	reviewedPlan(t, "")
	tok := autoPreview(t, "--up-to", "financial")["token"].(string)
	if c, out, e := run(t, nil, "plan", "approve", "hello", "--autonomous", "--up-to", "financial", "--confirm", tok, "--quote", "run it on its own"); c != 0 {
		t.Fatal(out, e)
	}
	if p := boardOf(t).Plans["hello"]; p.Status != "approved" || !p.Autonomous {
		t.Fatalf("%+v", p)
	}
}

func TestPlanApproveAutonomousRefusals(t *testing.T) { // AC-6
	reviewedPlan(t, "")
	plain := token(t, "plan:hello")
	rev := autoPreview(t)["token"].(string)
	before := eventCount(t)
	for _, args := range [][]string{
		{"plan", "approve", "hello", "--up-to", "financial", "--confirm", plain},
		{"plan", "approve", "hello", "--autonomous", "--up-to", "bogus"},
		{"plan", "reject", "hello", "--autonomous"},
		{"plan", "show", "hello", "--autonomous"},
	} {
		if c, _, e := run(t, nil, args...); c != 2 || !strings.Contains(e, "USAGE") {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
	for _, args := range [][]string{
		{"plan", "approve", "hello", "--autonomous", "--confirm", plain, "--via", "app"},                       // the plain token never approves autonomously
		{"plan", "approve", "hello", "--confirm", rev, "--via", "app"},                                         // the autonomous token never approves plainly
		{"plan", "approve", "hello", "--autonomous", "--up-to", "financial", "--confirm", rev, "--via", "app"}, // another ceiling
	} {
		if c, _, e := run(t, nil, args...); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
	// t.Setenv keeps EFK_RUN_ID=r1 for later calls; token() below resets it (it passes unset).
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": "r1"}, "plan", "approve", "hello", "--autonomous", "--confirm", rev, "--via", "app"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("worker: %d %s", c, e)
	}
	// The allowlist now lets the app send `plan approve <id>` without --confirm: efk must refuse it.
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "plan", "approve", "hello", "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_CONFIRM_REQUIRED") {
		t.Fatalf("no --confirm: %d %s", c, e)
	}
	if eventCount(t) != before {
		t.Fatal("a refusal wrote events")
	}
	// An applied config change makes the autonomous token stale.
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(cfg), "roles:\n", "roles:\n  extra: {command: \"true\"}\n", 1)), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "plan", "approve", "hello", "--autonomous", "--confirm", rev, "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("config change: %d %s", c, e)
	}
}

// AC-2: requests never carry autonomy; old callers are told where it moved.
func TestAskAutonomousIsRefused(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	before := eventCount(t)
	for _, args := range [][]string{
		{"ask", "add a hello file", "--id", "hello", "--autonomous"},
		{"ask", "--autonomous", "--file", "-", "--id", "hello", "--up-to", "reversible", "--via", "app"}, // the old app's preview
		{"ask", "--autonomous", "--file", "-", "--up-to", "reversible", "--confirm", "ab12cd34", "--via", "app"},
		{"ask", "--autonomous", "--probe"},
	} {
		if c, _, e := run(t, nil, args...); c != 1 || !strings.Contains(e, "ASK_AUTONOMY_MOVED") || !strings.Contains(e, "efk plan approve") {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
	for _, args := range [][]string{{"ask", "x", "--up-to", "financial"}, {"ask", "x", "--probe"}, {"ask", "x", "--confirm", "ab12cd34"}, {"ask", "x", "--via", "app"}} {
		if c, _, e := run(t, nil, args...); c != 2 || !strings.Contains(e, "USAGE") {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
	if eventCount(t) != before {
		t.Fatal("a refused ask wrote events")
	}
}

// AC-11: a plan its planner marked HUMAN never runs autonomously; a plain approval still works.
func TestPlanApproveAutonomousRefusesHumanTier(t *testing.T) {
	reviewedPlan(t, humanTierPlanner)
	before := eventCount(t)
	for _, args := range [][]string{
		{"plan", "approve", "hello", "--autonomous"},
		{"plan", "approve", "hello", "--autonomous", "--confirm", "deadbeef", "--via", "app"},
	} {
		if c, out, e := run(t, map[string]string{"EFK_RUN_ID": unset}, args...); c == 0 || !strings.Contains(out+e, "AUTONOMY_TIER_HUMAN") {
			t.Fatalf("%v: exit %d, %s %s", args, c, out, e)
		}
	}
	if n := eventCount(t); n != before {
		t.Fatalf("a refused autonomous approval wrote %d events", n-before)
	}
	wantPlainApproval(t)
}

// humanTierPlanner writes plan hello at tier HUMAN with one task.
const humanTierPlanner = `#!/bin/sh
printf 'id: hello
tier: HUMAN
## a: Write out.txt
Create out.txt.
' > "$1/plan.md"
echo '{"summary":"planned","artifacts":["plan.md"]}' > "$2/result.json"
`

// The in-write check: a config applied after decidePlan loaded the config, but before it writes,
// makes the autonomous approval stale, although the token matched the config it loaded.
func TestPlanApproveAutonomousConfigAppliedMidApproval(t *testing.T) {
	reviewedPlan(t, "")
	rev := autoPreview(t)["token"].(string)
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(cfg), "roles:\n", "roles:\n  extra: {command: \"true\"}\n", 1)), 0o644)
	cfgTok := token(t, "config")
	t.Cleanup(func() { afterDecideLoad = nil })
	afterDecideLoad = func() {
		afterDecideLoad = nil
		if c, _, e := run(t, nil, "apply", "--confirm", cfgTok); c != 0 {
			t.Errorf("apply: %s", e)
		}
	}
	if c, _, e := run(t, nil, "plan", "approve", "hello", "--autonomous", "--confirm", rev, "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("config applied mid-approval: %d %s", c, e)
	}
	if b := boardOf(t); b.Plans["hello"].Status != "reviewed" || countTasks(b, "hello") != 0 {
		t.Fatalf("approved under a config the human never saw: %+v", b.Plans["hello"])
	}
}

package cli

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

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

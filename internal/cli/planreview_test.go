package cli

import (
	"context"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func emitReview(t *testing.T, d eventlog.PlanData) {
	t.Helper()
	s := store.Open(".factory", store.Options{})
	err := s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("plan_reviewed", d)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func draftHello(t *testing.T) {
	t.Helper()
	plannerSetup(t, plannerScript)
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	for i := 0; i < 2; i++ {
		if c, out, e := run(t, nil, "daemon", "--once"); c != 0 {
			t.Fatal(out, e)
		}
	}
}

func TestReviewedPlanBlockOverride(t *testing.T) {
	draftHello(t)
	if p := boardOf(t).Plans["hello"]; p.Origin != "planner" || p.Status != "draft" {
		t.Fatalf("%+v", p)
	}
	old := token(t, "plan:hello")
	emitReview(t, eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "hello"}, ReviewVerdict: "BLOCK", FindingsSHA256: "X", BlockerCount: 2})
	_, out, _ := run(t, nil, "pending")
	if !strings.Contains(out, `"review_verdict":"BLOCK"`) || !strings.Contains(out, `"blockers":2`) {
		t.Fatal(out)
	}
	if _, out, _ := run(t, nil, "plan", "show", "hello"); !strings.Contains(out, `"review"`) || !strings.Contains(out, `"findings_sha256":"X"`) {
		t.Fatal(out)
	}
	if c, _, _ := run(t, nil, "plan", "approve", "hello", "--confirm", old); c == 0 {
		t.Fatal("pre-review token approved after review")
	}
	if c, out, e := run(t, nil, "plan", "approve", "hello", "--confirm", token(t, "plan:hello")); c != 0 || !strings.Contains(out, "hello.a") {
		t.Fatal(out, e)
	}
	if tk := task(t, "hello.a"); tk.Status != board.StatusQueued {
		t.Fatalf("%+v", tk)
	}
	found := false
	_ = eventlog.ReadFrom(context.Background(), ".factory/events.jsonl", 0, "", 0, func(e eventlog.Event, _ int64) error {
		if e.Type == "plan_approved" && strings.Contains(string(e.Data), `"override":true`) {
			found = true
		}
		return nil
	})
	if !found {
		t.Error("no override on plan_approved")
	}
}

func TestReviewedPlanPassNoOverrideAndReject(t *testing.T) {
	draftHello(t)
	emitReview(t, eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "hello"}, ReviewVerdict: "PASS"})
	if c, out, e := run(t, nil, "plan", "reject", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	if boardOf(t).Plans["hello"].Status != "rejected" {
		t.Fatal("not rejected")
	}
}

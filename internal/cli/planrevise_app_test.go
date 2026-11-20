package cli

import (
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// revisePlanner writes a g1 revision that answers the given responses.
func revisePlanner(t *testing.T, responses string) {
	t.Helper()
	sp := "planner.sh"
	body := "#!/bin/sh\nprintf 'id: g1\\n" + strings.ReplaceAll(responses, "\n", "\\n") +
		"## a: Write out.txt with hello\\nx\\n## b: Second\\ny\\n' > \"$1/plan.md\"\n" +
		"echo '{\"summary\":\"planned\",\"artifacts\":[\"plan.md\"]}' > \"$2/result.json\"\n"
	if err := os.WriteFile(sp, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

func eventTypes(t *testing.T, since int) []string {
	t.Helper()
	var out []string
	for _, e := range events(t)[since:] {
		out = append(out, e.Type)
	}
	return out
}

// C1 + C2: plan revise queues one planner task with the plan text, blockers and the owner note.
func TestPlanReviseQueuesPlanner(t *testing.T) {
	blockedPlan(t)
	c, out, e := run(t, nil, "plan", "revise", "g1", "--note", "  keep it small  ")
	if c != 0 || !strings.Contains(out, `"revise_task":"revise-g1-r1.plan"`) {
		t.Fatal(c, out, e)
	}
	b := boardOf(t)
	rt := b.Tasks["revise-g1-r1.plan"]
	if rt == nil || rt.Stage != "PLAN" || rt.Role != "planner" || rt.Status != board.StatusQueued {
		t.Fatalf("%+v", rt)
	}
	if b.Plans["g1"].Status != "reviewed" || b.Plans["revise-g1-r1"].Status != "approved" {
		t.Fatalf("%+v %+v", b.Plans["g1"], b.Plans["revise-g1-r1"])
	}
	d := taskDescription(b, eventlog.Blobs{Dir: ".factory/blobs/sha256"}, rt)
	for _, want := range []string{"id: g1", "- b1: step a is vague", "- b2: no test", "Owner note: keep it small\n", "L1| Review plan g1.", "- <blocker id>: FIX|CONTEST <note>", "n1: ok"} {
		if !strings.Contains(d, want) {
			t.Fatalf("description lacks %q:\n%s", want, d)
		}
	}
	if c, _, e := run(t, nil, "plan", "revise", "g1"); c == 0 || !strings.Contains(e, "PLAN_EXISTS") {
		t.Fatal("second revise while one is live must be PLAN_EXISTS", e)
	}
	if c, _, e := run(t, nil, "plan", "revise", "nope"); c == 0 || !strings.Contains(e, "PLAN_NOT_FOUND") {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "plan", "revise", "g1", "--note", strings.Repeat("x", 501)); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatal("over-long note", e)
	}
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": "r"}, "plan", "revise", "g1"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatal(e)
	}
}

func TestPlanReviseNeedsABlockedPlan(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	if c, _, e := run(t, nil, "plan", "revise", "g1"); c == 0 || !strings.Contains(e, "PLAN_NOT_BLOCKED") {
		t.Fatal("unreviewed draft", e)
	}
	daemonTicks(t, 3)
	if c, _, e := run(t, nil, "plan", "revise", "g1"); c == 0 || !strings.Contains(e, "PLAN_NOT_BLOCKED") {
		t.Fatal("approved plan", e)
	}
}

// C3: the planner's answer revises g1 in place; the review runs again; nothing is approved by it.
func TestIngestRevisedPlan(t *testing.T) {
	blockedPlan(t)
	revisePlanner(t, "- b1: FIX names the file\n- b2: CONTEST gate runs tests\n")
	if c, out, e := run(t, nil, "plan", "revise", "g1"); c != 0 {
		t.Fatal(out, e)
	}
	n := len(events(t))
	daemonTicks(t, 2) // planner run, ingest
	b := boardOf(t)
	if p := b.Plans["g1"]; p.Revision != 2 || p.Status != "draft" {
		t.Fatalf("%+v", p)
	}
	if rt := b.Tasks["revise-g1-r1.plan"]; rt.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v", rt)
	}
	ev := strings.Join(eventTypes(t, n), ",")
	if !strings.Contains(ev, "plan_revised") || strings.Contains(ev, "plan_approved") {
		t.Fatal(ev)
	}
	if rt := b.Tasks["g1.plan-review"]; rt.Status != board.StatusQueued {
		t.Fatalf("review not requeued: %+v", rt)
	}
	daemonTicks(t, 3)
	// g1 was added by a human (`plan add`), so its PASS review approves it via plan_review, as
	// before this change; neither revise nor its ingest ever emits plan_approved.
	for _, e := range events(t)[n:] {
		if e.Type == "plan_approved" && !strings.Contains(string(e.Data), `"approved_via":"plan_review"`) {
			t.Fatalf("approved outside the review gate: %s", e.Data)
		}
	}
	if p := boardOf(t).Plans["g1"]; p.Review == nil || p.Review.Verdict != "PASS" {
		t.Fatalf("%+v", p)
	}
}

// C4 + owner decision 5: a planner that answers only some blockers fails as a human decision.
func TestRevisionFailedIsAHumanDecision(t *testing.T) {
	blockedPlan(t)
	revisePlanner(t, "- b1: FIX only one\n")
	if c, out, e := run(t, nil, "plan", "revise", "g1"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 4)
	b := boardOf(t)
	rt := b.Tasks["revise-g1-r1.plan"]
	if rt.Status != board.StatusBlockedHuman || rt.LastError != "PLAN_RESPONSES_INCOMPLETE" || rt.Attempt > 1 {
		t.Fatalf("%+v", rt)
	}
	if p := b.Plans["g1"]; p.Revision != 0 || p.Status != "reviewed" {
		t.Fatalf("plan changed: %+v", p)
	}
	if it := pendingByID(t, "task:revise-g1-r1.plan"); it == nil {
		t.Fatal("no pending row")
	}
	// Revise again (with a note) replaces the failed attempt.
	revisePlanner(t, "- b1: FIX one\n- b2: FIX two\n")
	c, out, e := run(t, nil, "plan", "revise", "g1", "--note", "answer b2 too")
	if c != 0 || !strings.Contains(out, `"revise_task":"revise-g1-r1-2.plan"`) {
		t.Fatal(out, e)
	}
	if s := boardOf(t).Tasks["revise-g1-r1.plan"].Status; s != board.StatusCancelled {
		t.Fatal("failed attempt not cancelled:", s)
	}
	daemonTicks(t, 2)
	if p := boardOf(t).Plans["g1"]; p.Revision != 2 {
		t.Fatalf("%+v", p)
	}
}

// A non-revise planner that writes an existing plan id is still PLAN_EXISTS.
func TestAskPlannerCannotOverwritePlan(t *testing.T) {
	blockedPlan(t)
	revisePlanner(t, "- b1: FIX a\n- b2: FIX b\n")
	if c, out, e := run(t, nil, "ask", "rewrite g1", "--id", "other"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 4)
	b := boardOf(t)
	if p := b.Plans["g1"]; p.Revision != 0 {
		t.Fatalf("ask planner revised g1: %+v", p)
	}
	found := false
	for _, e := range events(t) {
		if e.Type == "verified_fail" && strings.Contains(string(e.Data), `"task_id":"ask-other.plan"`) && strings.Contains(string(e.Data), "PLAN_EXISTS") {
			found = true
		}
	}
	if !found {
		t.Fatal("ask planner writing g1 did not fail PLAN_EXISTS")
	}
}

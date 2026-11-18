package cli

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func lastApproval(t *testing.T, typ string) eventlog.Approval {
	t.Helper()
	evs := events(t)
	for i := len(evs) - 1; i >= 0; i-- {
		if evs[i].Type == typ {
			var a eventlog.Approval
			if err := json.Unmarshal(evs[i].Data, &a); err != nil {
				t.Fatal(err)
			}
			return a
		}
	}
	t.Fatalf("no %s event", typ)
	return eventlog.Approval{}
}

// AC-9 (apply): no TTY, no quote, `--via app` with the current token succeeds and records "app".
func TestApplyViaApp(t *testing.T) {
	setup(t, cfgV1)
	tok := token(t, "config")
	if c, _, e := run(t, human, "apply", "--confirm", tok, "--via", "app", "--quote", "yes"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatalf("quote with --via app: %d %s", c, e)
	}
	if c, _, e := run(t, workerEnv, "apply", "--confirm", tok, "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_FROM_WORKER") {
		t.Fatalf("worker: %d %s", c, e)
	}
	if c, _, e := run(t, human, "apply", "--confirm", "deadbeef", "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("stale: %d %s", c, e)
	}
	if c, out, e := run(t, human, "apply", "--confirm", tok, "--via", "app"); c != 0 || strings.Contains(e, "APPROVAL_QUOTE_REQUIRED") {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if a := lastApproval(t, "config_applied"); a.ApprovedVia != "app" || a.Quote != "" || a.QuoteSHA256 != "" {
		t.Fatalf("%+v", a)
	}
}

// AC-9 (approve effect) + pending effect entries carry task_id.
func TestApproveEffectViaApp(t *testing.T) {
	selfRig(t, cfgV1, effect.Reversible)
	_, out, _ := run(t, human, "pending")
	if !strings.Contains(out, `"id":"effect:e1"`) || !strings.Contains(out, `"task_id":"t1"`) {
		t.Fatalf("pending lacks task_id: %s", out)
	}
	tok := token(t, "effect:e1")
	if c, _, e := run(t, human, "approve", "effect:e1", "--confirm", tok, "--via", "app", "--quote", "y"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--confirm", tok, "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_FROM_WORKER") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, human, "approve", "effect:e1", "--confirm", "deadbeef", "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("%d %s", c, e)
	}
	if c, out, e := run(t, human, "approve", "effect:e1", "--confirm", tok, "--via", "app"); c != 0 || !strings.Contains(out, `"approved_via":"app"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if a := lastApproval(t, "effect_approved"); a.ApprovedVia != "app" || a.Quote != "" {
		t.Fatalf("%+v", a)
	}
}

// AC-9 (plan approve) and `plan show` title.
func TestPlanApproveViaAppAndTitle(t *testing.T) {
	askHello(t, "o.a")
	daemonTicks(t, 2)
	tok := token(t, "plan:hello")
	if c, _, e := run(t, human, "plan", "approve", "hello", "--confirm", tok, "--via", "app", "--quote", "y"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, workerEnv, "plan", "approve", "hello", "--confirm", tok, "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_FROM_WORKER") && !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, human, "plan", "approve", "hello", "--confirm", "deadbeef", "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("%d %s", c, e)
	}
	if c, out, e := run(t, human, "plan", "approve", "hello", "--confirm", tok, "--via", "app"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if a := lastApproval(t, "plan_approved"); a.ApprovedVia != "app" || a.Quote != "" {
		t.Fatalf("%+v", a)
	}
}

func TestPlanShowTitle(t *testing.T) {
	askHello(t, "o.a")
	daemonTicks(t, 2)
	if c, out, e := run(t, nil, "plan", "show", "hello"); c != 0 || !strings.Contains(out, `"title":""`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

// AC-10: --expect-status guards cancel against a task that moved since the dialog opened.
func TestCancelExpectStatus(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a", "p.b")
	emitT(t, em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.a", RunID: "r1"}}))
	if got := task(t, "p.a").Status; got != board.StatusClaimed {
		t.Fatalf("setup: %s", got)
	}
	if c, _, e := run(t, nil, "cancel", "p.a", "--expect-status", "queued"); c == 0 || !strings.Contains(e, "STATUS_CHANGED") {
		t.Fatalf("%d %s", c, e)
	}
	if got := task(t, "p.a").Status; got != board.StatusClaimed {
		t.Fatalf("task moved: %s", got)
	}
	if c, _, e := run(t, nil, "cancel", "p.b", "--expect-status", "queued"); c != 0 {
		t.Fatal(e)
	}
	if got := task(t, "p.b").Status; got != board.StatusCancelled {
		t.Fatalf("%s", got)
	}
}

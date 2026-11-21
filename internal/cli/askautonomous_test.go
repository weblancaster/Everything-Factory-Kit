package cli

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func eventCount(t *testing.T) int {
	t.Helper()
	n := 0
	_ = eventlog.ReadFrom(context.Background(), ".factory/events.jsonl", 0, "", 0, func(eventlog.Event, int64) error { n++; return nil })
	return n
}

func askPreview(t *testing.T, args ...string) map[string]any {
	t.Helper()
	c, out, e := run(t, map[string]string{"EFK_RUN_ID": unset}, append([]string{"ask"}, args...)...)
	if c != 0 {
		t.Fatalf("preview %v: %d %s", args, c, e)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(out), &m); err != nil {
		t.Fatal(err, out)
	}
	return m
}

// grantedAsk asks for plan hello autonomously up to ceiling and confirms it.
func grantedAsk(t *testing.T, ceiling string) {
	t.Helper()
	tok := askPreview(t, "add a hello file", "--id", "hello", "--autonomous", "--up-to", ceiling)["token"].(string)
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello", "--autonomous", "--up-to", ceiling, "--confirm", tok, "--via", "app"); c != 0 || !strings.Contains(out, "ask-hello") {
		t.Fatal(out, e)
	}
}

func TestAskAutonomousPreviewEmitsNothing(t *testing.T) { // AC-5
	reviewerSetup(t, passJSON, "")
	before := eventCount(t)
	m := askPreview(t, "add a hello file", "--id", "hello", "--autonomous", "--up-to", "irreversible", "--via", "app")
	if m["token"] == "" || m["ceiling"] != "irreversible" || m["plan_id"] != "hello" ||
		!strings.Contains(m["what"].(string), "agents will approve the plan's tasks and self-approve effects up to irreversible without asking you; you will not review the task list") {
		t.Fatalf("%v", m)
	}
	for _, k := range []string{"self_approve_applied", "kinds_forced_false", "next"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("missing %s: %v", k, m)
		}
	}
	if d := askPreview(t, "  add a hello file \n", "--id", "hello", "--autonomous"); d["ceiling"] != "reversible" || d["token"] == m["token"] {
		t.Fatalf("default ceiling / token binds ceiling: %v", d)
	}
	pr := askPreview(t, "--autonomous", "--probe")
	if _, ok := pr["self_approve_applied"]; !ok || pr["token"] != nil {
		t.Fatalf("%v", pr)
	}
	if eventCount(t) != before {
		t.Fatal("preview/probe emitted")
	}
}

func TestAskAutonomousRefusals(t *testing.T) { // AC-5
	reviewerSetup(t, passJSON, "")
	if c, _, e := run(t, nil, "ask", "x", "--autonomous", "--up-to", "bogus"); c != 2 || !strings.Contains(e, "USAGE") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, nil, "ask", "x", "--up-to", "financial"); c != 2 || !strings.Contains(e, "USAGE") {
		t.Fatalf("--up-to without --autonomous: %d %s", c, e)
	}
	before := eventCount(t)
	tok := askPreview(t, "add a hello file", "--id", "hello", "--autonomous")["token"].(string)
	for _, args := range [][]string{
		{"ask", "add a hello file", "--id", "hello", "--autonomous", "--confirm", "deadbeef", "--via", "app"},                  // wrong
		{"ask", "other text", "--id", "hello", "--autonomous", "--confirm", tok, "--via", "app"},                               // other request
		{"ask", "add a hello file", "--id", "hello", "--autonomous", "--up-to", "financial", "--confirm", tok, "--via", "app"}, // other ceiling
		{"ask", "add a hello file", "--id", "hello2", "--autonomous", "--confirm", tok, "--via", "app"},                        // other id
	} {
		if c, _, e := run(t, nil, args...); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": "r1"}, "ask", "add a hello file", "--id", "hello", "--autonomous", "--confirm", tok, "--via", "app"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("worker: %d %s", c, e)
	}
	if eventCount(t) != before {
		t.Fatal("refusals emitted")
	}
	// token goes stale when the applied config changes
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(cfg), "roles:\n", "roles:\n  extra: {command: \"true\"}\n", 1)), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "ask", "add a hello file", "--id", "hello", "--autonomous", "--confirm", tok, "--via", "app"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("config change: %d %s", c, e)
	}
}

func TestAskAutonomousNeedsReviewRole(t *testing.T) {
	plannerSetup(t, plannerScript)
	if c, _, e := run(t, nil, "ask", "x", "--autonomous"); c == 0 || !strings.Contains(e, "AUTONOMY_NEEDS_REVIEW") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestAskWithoutAutonomousUnchanged(t *testing.T) { // AC-3
	reviewerSetup(t, passJSON, "")
	c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello")
	if c != 0 || strings.Contains(out, "token") {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	if b.Plans["ask-hello"].RequestGrant != nil {
		t.Fatal("grant without --autonomous")
	}
	if d := taskDescription(b, (&cfgEnv{dir: ".factory"}).blobs(), b.Tasks["ask-hello.plan"]); !strings.Contains(d, "A human approves the plan before any of its tasks run.") {
		t.Fatal(d)
	}
	daemonTicks(t, 5)
	if p := boardOf(t).Plans["hello"]; p.Status != "reviewed" || p.RequestGrant != nil {
		t.Fatalf("%+v", p)
	}
}

func TestAskAutonomousPassApprovesAndGrantsTasks(t *testing.T) { // AC-1, AC-2
	reviewerSetup(t, passJSON, "")
	grantedAsk(t, "irreversible")
	b := boardOf(t)
	g := b.Plans["ask-hello"].RequestGrant
	if g == nil || g.Ceiling != "irreversible" || g.ApprovedVia != "app" {
		t.Fatalf("%+v", g)
	}
	if d := taskDescription(b, (&cfgEnv{dir: ".factory"}).blobs(), b.Tasks["ask-hello.plan"]); !strings.Contains(d, "Plan review approves this plan; a human granted autonomy.") {
		t.Fatal(d)
	}
	daemonTicks(t, 5)
	b = boardOf(t)
	p := b.Plans["hello"]
	if p.Status != "approved" || p.RequestGrant == nil || p.RequestGrant.From != "ask-hello" || p.Autonomous {
		t.Fatalf("%+v %+v", p, p.RequestGrant)
	}
	tk := b.Tasks["hello.a"]
	if tk == nil || !tk.AutoApprove.Enabled || tk.AutoApprove.Ceiling != "irreversible" {
		t.Fatalf("%+v", tk)
	}
	via := ""
	_ = eventlog.ReadFrom(context.Background(), ".factory/events.jsonl", 0, "", 0, func(e eventlog.Event, _ int64) error {
		if e.Type == "plan_approved" && strings.Contains(string(e.Data), `"plan_id":"hello"`) {
			var d eventlog.PlanData
			_ = json.Unmarshal(e.Data, &d)
			via = d.ApprovedVia
		}
		return nil
	})
	if via != "plan_review" {
		t.Fatalf("approved_via %q", via)
	}
	// selfProof's decision: task override, kind pin stays authoritative.
	applied, _, _ := config.Applied(context.Background(), store.Open(".factory", store.Options{}), (&cfgEnv{dir: ".factory"}).blobs())
	ov := config.TaskOverride{Enabled: tk.AutoApprove.Enabled, Ceiling: tk.AutoApprove.Ceiling}
	if ok, reason := config.SelfApproveDecision(applied, "k", "irreversible", ov); !ok || reason != config.SelfApproveReasonTaskOverride {
		t.Fatalf("%v %s", ok, reason)
	}
	if ok, _ := config.SelfApproveDecision(applied, "k", "financial", ov); ok {
		t.Fatal("above ceiling allowed")
	}
	if _, out, _ := run(t, nil, "plan", "show", "hello"); !strings.Contains(out, `"autonomous_request":{"ceiling":"irreversible"`) {
		t.Fatal(out)
	}
	Register("task", TaskAdd(nil))
	if _, out, _ := run(t, nil, "task", "show", "hello.a"); !strings.Contains(out, `"auto_approve":{`) || !strings.Contains(out, `"enabled":true`) {
		t.Fatal(out)
	}
}

func TestAskAutonomousFinancialMakesPlanAutonomous(t *testing.T) { // R1
	reviewerSetup(t, passJSON, "")
	grantedAsk(t, "financial")
	daemonTicks(t, 5)
	if p := boardOf(t).Plans["hello"]; p.Status != "approved" || !p.Autonomous {
		t.Fatalf("%+v", p)
	}
}

func TestAskAutonomousBlockWaitsThenOverrideGrants(t *testing.T) { // AC-4, R7
	reviewerSetup(t, `{"verdict":"BLOCK","findings":[{"id":"b1","severity":"blocker","text":"no","quote":"Write out.txt"}]}`, "")
	grantedAsk(t, "reversible")
	daemonTicks(t, 5)
	b := boardOf(t)
	if b.Plans["hello"].Status != "reviewed" || countTasks(b, "hello") != 0 {
		t.Fatalf("%+v", b.Plans["hello"])
	}
	// Human override of the BLOCK (gate removed, so the BLOCK plan is approvable with override).
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	var keep []string
	for _, l := range strings.Split(string(cfg), "\n") {
		if !strings.Contains(l, "plan_reviewer:") {
			keep = append(keep, l)
		}
	}
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Join(keep, "\n")), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	if c, out, e := run(t, nil, "plan", "approve", "hello", "--confirm", token(t, "plan:hello")); c != 0 {
		t.Fatal(out, e)
	}
	if tk := task(t, "hello.a"); !tk.AutoApprove.Enabled || tk.AutoApprove.Ceiling != "reversible" {
		t.Fatalf("%+v", tk)
	}
}

const otherIDPlanner = `#!/bin/sh
printf 'id: other
## a: Write out.txt
Create out.txt.
' > "$1/plan.md"
echo '{"summary":"planned","artifacts":["plan.md"]}' > "$2/result.json"
`

func TestAskAutonomousPlanIDMismatchFails(t *testing.T) { // R3
	reviewerSetup(t, passJSON, "")
	_ = os.WriteFile("planner.sh", []byte(otherIDPlanner), 0o755)
	grantedAsk(t, "reversible")
	daemonTicks(t, 2)
	b := boardOf(t)
	if b.Plans["other"] != nil {
		t.Fatal("mismatched plan recorded")
	}
	if tk := b.Tasks["ask-hello.plan"]; tk.LastError != "PLAN_ID_MISMATCH" && tk.Status != board.StatusVerifiedFail {
		t.Fatalf("%+v", tk)
	}
}

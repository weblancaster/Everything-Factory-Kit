package cli

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

const blockJSON = `{"verdict":"BLOCK","findings":[{"id":"b1","severity":"blocker","text":"step a is vague","quote":"Write out.txt"},{"id":"b2","severity":"blocker","text":"no test","quote":"Write out.txt"},{"id":"n1","severity":"note","text":"ok"}]}`

// blockedPlan adds g1 and runs its review to BLOCK (b1, b2), then switches the reviewer to PASS.
func blockedPlan(t *testing.T) string {
	t.Helper()
	src := reviewerSetup(t, blockJSON, "")
	addGated(t, "g1")
	daemonTicks(t, 3)
	if p := boardOf(t).Plans["g1"]; p.Status != "reviewed" || p.Review.Verdict != "BLOCK" {
		t.Fatalf("%+v", p)
	}
	_ = os.WriteFile(src, []byte(passJSON), 0o644)
	return src
}

func writeRevision(responses string) {
	_ = os.WriteFile("g1.md", []byte("id: g1\n"+responses+"## a: Write out.txt with hello\nx\n## b: Second\ny\ntest: z\n"), 0o644)
}

func TestReviseBlockedPlanInPlace(t *testing.T) { // AC-1, AC-4, AC-5
	blockedPlan(t)
	old := boardOf(t).Plans["g1"].PlanSHA256
	writeRevision("- b1: FIX step a now names the file and content\n- b2: CONTEST the gate runs the tests\n")
	c, out, e := run(t, nil, "plan", "add", "g1.md")
	if c != 0 || !strings.Contains(out, `"revision":2`) || !strings.Contains(out, `"review_task":"g1.plan-review"`) {
		t.Fatal(c, out, e)
	}
	b := boardOf(t)
	p, rt := b.Plans["g1"], b.Tasks["g1.plan-review"]
	if p.Status != "draft" || p.PlanSHA256 == old || p.Revision != 2 || p.Review != nil || p.PriorReview == nil || p.PriorReview.BlockerCount != 2 {
		t.Fatalf("%+v", p)
	}
	if rt.Status != board.StatusQueued || rt.Attempt != 0 {
		t.Fatalf("%+v", rt)
	}
	d := taskDescription(b, eventlog.Blobs{Dir: ".factory/blobs/sha256"}, rt)
	for _, want := range []string{"b1: FIX step a now names", "b2: CONTEST", "Previous review blockers", "- b1: step a is vague", "- b2: no test"} {
		if !strings.Contains(d, want) {
			t.Fatalf("capsule lacks %q:\n%s", want, d)
		}
	}
	if strings.Contains(d, "- n1:") {
		t.Fatal("notes listed as prior blockers")
	}
	daemonTicks(t, 3)
	b = boardOf(t)
	if b.Plans["g1"].Status != "approved" || b.Tasks["g1.a"] == nil || b.Plans["g1-v2"] != nil {
		t.Fatalf("%+v %v", b.Plans["g1"], b.Plans)
	}
	if c, _, e := run(t, nil, "plan", "add", "g1.md"); c == 0 || !strings.Contains(e, "PLAN_EXISTS") { // AC-7
		t.Fatal(e)
	}
}

func TestReviseNeedsEveryBlockerAnswered(t *testing.T) { // AC-2, AC-3
	blockedPlan(t)
	before := boardOf(t).Plans["g1"].PlanSHA256
	for name, resp := range map[string]string{
		"missing": "- b1: FIX done\n",
		"unknown": "- b1: FIX done\n- b2: FIX done\n- b9: FIX extra\n",
		"none":    "",
	} {
		writeRevision(resp)
		if c, _, e := run(t, nil, "plan", "add", "g1.md"); c == 0 || !strings.Contains(e, "PLAN_RESPONSES_INCOMPLETE") {
			t.Fatal(name, e)
		}
	}
	if p := boardOf(t).Plans["g1"]; p.PlanSHA256 != before || p.Revision != 0 || p.Status != "reviewed" {
		t.Fatalf("%+v", p)
	}
}

func TestResponsesWithoutPriorReviewRefused(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	_ = os.WriteFile("n.md", []byte("id: n\n- x1: FIX something\n## a: A\nx\n"), 0o644)
	if c, _, e := run(t, nil, "plan", "add", "n.md"); c == 0 || !strings.Contains(e, "PLAN_RESPONSES_INCOMPLETE") {
		t.Fatal(e)
	}
}

func TestReviseVoidsOldToken(t *testing.T) { // AC-6
	blockedPlan(t)
	tok := "stale-token" // a BLOCK plan has no token; any pre-revision value must stay void
	writeRevision("- b1: FIX a\n- b2: FIX b\n")
	if c, _, e := run(t, nil, "plan", "add", "g1.md"); c != 0 {
		t.Fatal(e)
	}
	if c, _, _ := run(t, nil, "plan", "approve", "g1", "--confirm", tok); c == 0 {
		t.Fatal("old token approved a revised plan")
	}
}

func TestReviseWhileReviewClaimed(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	s := store.Open(".factory", store.Options{})
	err := s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "g1.plan-review", RunID: "r1"}, WorkerTokenSHA256: worker.TokenSHA("old")})
		return err
	})
	_ = s.Close(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	writeRevision("")
	if c, out, e := run(t, nil, "plan", "add", "g1.md"); c != 0 || !strings.Contains(out, `"revision":2`) {
		t.Fatal(out, e)
	}
	if rt := task(t, "g1.plan-review"); rt.Status != board.StatusQueued {
		t.Fatalf("%+v", rt)
	}
	Register("submit", Submit)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "old"}, "submit"); c == 0 || !strings.Contains(e, "TASK_NOT_CLAIMED") {
		t.Fatal("old worker submit accepted", e)
	}
}

func TestResponsesOmittedKeepsHash(t *testing.T) { // AC-8
	p, err := plan.Parse("p.md", []byte("id: p\n## a: A\nx\n"), "engineer")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(p)
	if strings.Contains(string(b), "responses") {
		t.Fatal(string(b))
	}
}

func TestReferenceDocumentsRevision(t *testing.T) { // AC-9
	for f, wants := range map[string][]string{
		"../../docs/reference.md":                 {"PLAN_RESPONSES_INCOMPLETE", "plan_revised"},
		"../../SKILLS/efk/references/operator.md": {"same id"},
	} {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, w := range wants {
			if !strings.Contains(string(raw), w) {
				t.Errorf("%s lacks %q", f, w)
			}
		}
	}
}

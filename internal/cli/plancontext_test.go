package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
)

func TestReviewPlanTextIncludesContext(t *testing.T) { // AC-3
	p := plan.Plan{ID: "p1", Tier: "AUTO", Context: "Shared constraints\nids match ^[a-z]+$",
		Responses: []plan.Response{{ID: "r1", Action: "FIX", Note: "done"}}, Tasks: []plan.Task{{ID: "a", Description: "Do"}}}
	txt := reviewPlanText(p)
	ci, ti, ri := strings.Index(txt, "ids match ^[a-z]+$"), strings.Index(txt, "## a: Do"), strings.Index(txt, "- r1: FIX done")
	if ci < 0 || ci > ti || ci < ri {
		t.Fatalf("context misplaced:\n%s", txt)
	}
	if d := reviewDescription(p, nil); !strings.Contains(d, "| ids match ^[a-z]+$") {
		t.Fatalf("context not numbered:\n%s", d)
	}
	p.Context = ""
	if want := "Review plan p1.\n\ntier: AUTO\n\nResponses to the previous review:\n- r1: FIX done\n\n## a: Do\n\n"; reviewPlanText(p) != want {
		t.Fatalf("no-context text changed:\n%q", reviewPlanText(p))
	}
}

func TestProduceCapsuleHasPlanContext(t *testing.T) { // AC-4
	daemonSetup(t, "AUTO")
	_ = os.WriteFile("a0.md", []byte("id: a0\nShared constraints: never touch prod\n\n## a: Write out.txt\n"), 0o644)
	if c, out, e := run(t, nil, "plan", "add", "a0.md"); c != 0 {
		t.Fatal(out, e)
	}
	if c, out, e := run(t, nil, "daemon", "--once"); c != 0 {
		t.Fatal(out, e)
	}
	tk := task(t, "a0.a")
	b, err := os.ReadFile(filepath.Join(".factory", "runs", tk.RunID, "capsule.md"))
	if err != nil {
		t.Fatal(tk, err)
	}
	if c := string(b); !strings.Contains(c, "## Plan context\n\nShared constraints: never touch prod") {
		t.Fatal(c)
	}
}

func TestSettleSynthesizesResultForReview(t *testing.T) { // AC-5
	src := filepath.Join(t.TempDir(), "moved.txt")
	_ = os.WriteFile(src, []byte(passJSON), 0o644)
	reviewerSetup(t, "", "cp "+src+" \"$1/review.json\"; exit 0")
	addGated(t, "g1")
	daemonTicks(t, 2)
	rt := boardOf(t).Tasks["g1.plan-review"]
	if rt.Status == board.StatusBlocked || rt.LastError == "NO_RESULT" {
		t.Fatalf("%+v", rt)
	}
	if b := boardOf(t); b.Plans["g1"].Status != "approved" {
		t.Fatalf("%+v %+v", b.Plans["g1"], rt)
	}
	r, _ := os.ReadFile(filepath.Join(".factory", "runs", rt.RunID, "result.json"))
	if !strings.Contains(string(r), "PASS (result.json synthesized by efk)") {
		t.Fatal(string(r))
	}
}

func TestSettleReviewWithoutAnyFileBlocks(t *testing.T) { // AC-6
	reviewerSetup(t, "", "exit 0")
	addGated(t, "g1")
	daemonTicks(t, 1) // the first NO_RESULT is retried automatically once (fails on main: blocks at once)
	if rt := boardOf(t).Tasks["g1.plan-review"]; rt.Status != board.StatusQueued || rt.LastError != "NO_RESULT" {
		t.Fatalf("first: %+v", rt)
	}
	daemonTicks(t, 1)
	if rt := boardOf(t).Tasks["g1.plan-review"]; rt.Status != board.StatusBlocked || rt.LastError != "NO_RESULT" {
		t.Fatalf("%+v", rt)
	}
}

func TestSettleSynthesizedInvalidReviewFailsIngest(t *testing.T) { // QA: invalid review.json still submits, then ingest rejects it
	src := filepath.Join(t.TempDir(), "bad.txt")
	_ = os.WriteFile(src, []byte(`{"verdict":"MAYBE"}`), 0o644)
	reviewerSetup(t, "", "cp "+src+" \"$1/review.json\"; exit 0")
	addGated(t, "g1")
	daemonTicks(t, 2)
	rt := boardOf(t).Tasks["g1.plan-review"]
	if rt.LastError != "PLAN_REVIEW_INVALID" {
		t.Fatalf("%+v", rt)
	}
	if b := boardOf(t); b.Plans["g1"].Status == "approved" {
		t.Fatalf("%+v", b.Plans["g1"])
	}
}

func TestReviewInstructionsFlagOverlapAndMissingDependsOn(t *testing.T) {
	p := plan.Plan{ID: "p1", Tier: "AUTO", Tasks: []plan.Task{{ID: "a", Description: "Do"}}}
	d := reviewDescription(p, nil)
	for _, want := range []string{"same file or behaviour without a depends_on", "missing from that task's depends_on line"} {
		if !strings.Contains(d, want) {
			t.Fatalf("review instructions lack %q:\n%s", want, d)
		}
	}
}

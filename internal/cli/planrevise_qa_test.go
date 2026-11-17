package cli

import (
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func TestRevise_QARevisionThree(t *testing.T) {
	src := blockedPlan(t)
	_ = os.WriteFile(src, []byte(`{"verdict":"BLOCK","findings":[{"id":"c1","severity":"blocker","text":"still vague","quote":"Write out.txt"}]}`), 0o644)
	writeRevision("- b1: FIX a\n- b2: FIX b\n")
	if c, _, e := run(t, nil, "plan", "add", "g1.md"); c != 0 {
		t.Fatal(e)
	}
	daemonTicks(t, 3)
	p := boardOf(t).Plans["g1"]
	if p.Status != "reviewed" || p.Review.Verdict != "BLOCK" {
		t.Fatalf("%+v", p)
	}
	_ = os.WriteFile(src, []byte(passJSON), 0o644)
	writeRevision("- b1: FIX a\n")
	if c, _, e := run(t, nil, "plan", "add", "g1.md"); c == 0 || !strings.Contains(e, "PLAN_RESPONSES_INCOMPLETE") {
		t.Fatal("old ids accepted", e)
	}
	writeRevision("- c1: FIX now concrete\n")
	c, out, e := run(t, nil, "plan", "add", "g1.md")
	if c != 0 || !strings.Contains(out, `"revision":3`) {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	d := taskDescription(b, eventlog.Blobs{Dir: ".factory/blobs/sha256"}, b.Tasks["g1.plan-review"])
	if !strings.Contains(d, "- c1: still vague") || strings.Contains(d, "- b1: step a") {
		t.Fatal(d)
	}
	daemonTicks(t, 3)
	if s := boardOf(t).Plans["g1"].Status; s != "approved" {
		t.Fatal(s)
	}
}

// Re-adding a revision while its re-review is still pending (draft, responses already present).
func TestRevise_QAReviseDraftRevisionAgain(t *testing.T) {
	blockedPlan(t)
	writeRevision("- b1: FIX a\n- b2: FIX b\n")
	if c, _, e := run(t, nil, "plan", "add", "g1.md"); c != 0 {
		t.Fatal(e)
	}
	writeRevision("- b1: FIX a better\n- b2: FIX b\n")
	c, out, e := run(t, nil, "plan", "add", "g1.md")
	t.Logf("c=%d out=%s err=%s", c, out, e)
	if c != 0 {
		t.Fatal("editing a pending revision refused:", e)
	}
}

func TestRevise_QAYAMLResponsesAndValidation(t *testing.T) {
	blockedPlan(t)
	y := "id: g1\nresponses:\n  - {id: b1, action: FIX, note: done}\n  - {id: b2, action: CONTEST, note: fine}\ntasks:\n  - {id: a, description: Write out.txt with hello}\n"
	for name, body := range map[string]string{
		"dup":   "id: g1\nresponses:\n  - {id: b1, action: FIX, note: x}\n  - {id: b1, action: FIX, note: y}\ntasks:\n  - {id: a, description: d}\n",
		"empty": "id: g1\nresponses:\n  - {id: b1, action: FIX, note: \"  \"}\n  - {id: b2, action: FIX, note: y}\ntasks:\n  - {id: a, description: d}\n",
		"act":   "id: g1\nresponses:\n  - {id: b1, action: fix, note: x}\n  - {id: b2, action: FIX, note: y}\ntasks:\n  - {id: a, description: d}\n",
	} {
		_ = os.WriteFile("g1.yaml", []byte(body), 0o644)
		if c, _, e := run(t, nil, "plan", "add", "g1.yaml"); c == 0 || !strings.Contains(e, "PLAN_INVALID") {
			t.Fatal(name, e)
		}
	}
	_ = os.WriteFile("g1.md", nil, 0)
	writeRevision("- b1: FIX x\n- b1: FIX y\n")
	if c, _, e := run(t, nil, "plan", "add", "g1.md"); c == 0 || !strings.Contains(e, "PLAN_INVALID") {
		t.Fatal("md dup", e)
	}
	_ = os.WriteFile("g1.yaml", []byte(y), 0o644)
	if c, out, e := run(t, nil, "plan", "add", "g1.yaml"); c != 0 || !strings.Contains(out, `"revision":2`) {
		t.Fatal(out, e)
	}
}

package cli

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
)

type ivOut struct {
	Done     bool
	Question *interview.Question
}

func ivNext(t *testing.T, out string) ivOut {
	t.Helper()
	var o ivOut
	if err := json.Unmarshal([]byte(out), &o); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	return o
}

func TestInterviewDrivenByHarness(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("interview", Interview)
	Register("verify-log", VerifyLog)
	c, out, e := run(t, nil, "interview", "start")
	if c != 0 {
		t.Fatal(e)
	}
	ans := map[string]string{"packs": "sdlc", "goals": "ship small PRs", "constraints": "none", "never": "force-push",
		"metrics": "", "amb.metrics": "PRs merged", "cadence": "on request", "harness": "", "sdlc.repo": "", "sdlc.merge": "REVIEWED"}
	for i := 0; ; i++ {
		o := ivNext(t, out)
		if o.Done {
			break
		}
		if i > 20 {
			t.Fatal("no end")
		}
		a, ok := ans[o.Question.ID]
		if !ok {
			t.Fatalf("unexpected %s", o.Question.ID)
		}
		if c, out, e = run(t, nil, "interview", "answer", o.Question.ID, a); c != 0 {
			t.Fatal(e)
		}
	}
	if c, _, e := run(t, nil, "interview", "start"); c == 0 || !strings.Contains(e, "INTERVIEW_EXISTS") {
		t.Fatal(e)
	}
	// A clarify pass that tries to write config is refused and changes nothing.
	_ = os.WriteFile("bad.json", []byte(`{"questions":[],"gates":{"commands":{"test":"true"}}}`), 0o644)
	if c, _, e := run(t, nil, "interview", "clarify", "bad.json"); c == 0 || !strings.Contains(e, "INTERVIEW_CLARIFY_INVALID") {
		t.Fatal(e)
	}
	_ = os.WriteFile("ok.json", []byte(`{"questions":[{"text":"Which branch is protected?","why":"merge"}]}`), 0o644)
	if c, out, e := run(t, nil, "interview", "clarify", "ok.json"); c != 0 || !strings.Contains(out, `"added":1`) {
		t.Fatal(out, e)
	}
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_INCOMPLETE") {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "answer", "llm.1", "main"); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_NO_WORKFLOW") {
		t.Fatal(e)
	}
	_ = os.WriteFile("wf.yaml", []byte("id: ship-pr\nname: Ship a PR\ntrigger: on request\ndone_when: PR merged\nsteps:\n  - do: write the change\n    human_decides: false\n  - do: approve merge\n    human_decides: true\n"), 0o644)
	if c, out, e := run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 || !strings.Contains(out, `"workflows":1`) {
		t.Fatal(out, e)
	}
	_ = os.WriteFile("bad.yaml", []byte("id: X\n"), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "bad.yaml"); c == 0 || !strings.Contains(e, "WORKFLOW_INVALID") {
		t.Fatal(e)
	}
	_ = os.WriteFile("two.yaml", append(append(must(os.ReadFile("wf.yaml")), []byte("---\n")...), must(os.ReadFile("wf.yaml"))...), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "two.yaml"); c == 0 || !strings.Contains(e, "exactly one workflow") {
		t.Fatal(e)
	}
	_ = os.WriteFile("wrapped.yaml", []byte("workflows:\n  - id: x\n"), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "wrapped.yaml"); c == 0 || !strings.Contains(e, "ONE workflow object") {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "workflow", "missing.yaml"); c == 0 || !strings.Contains(e, "cannot read workflow file") {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_INCOMPLETE") {
		t.Fatal("done must wait for workflow gaps", e)
	}
	finishWorkflows(t, "ship-pr")
	c, out, e = run(t, nil, "interview", "done")
	if c != 0 {
		t.Fatal(e)
	}
	b, _ := os.ReadFile(".factory/intent.yaml")
	in, err := interview.ParseIntent(b)
	if err != nil || in.Packs[0] != "sdlc" || in.SuccessMetrics[0] != "PRs merged" || in.Pack["sdlc"]["merge_tier"] != "REVIEWED" || len(in.Clarifications) != 1 {
		t.Fatalf("%v %s", err, b)
	}
	if len(in.Workflows) != 1 || in.Workflows[0].Steps[1].HumanDecides == nil || !*in.Workflows[0].Steps[1].HumanDecides {
		t.Fatalf("%s", b)
	}
	log, _ := os.ReadFile(".factory/events.jsonl")
	if !strings.Contains(string(log), `"intent_recorded"`) {
		t.Fatal("no intent_recorded event")
	}
	if c, _, e := run(t, nil, "verify-log"); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "x"}, "interview", "next"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatal(e)
	}
}

func must(b []byte, err error) []byte {
	if err != nil {
		panic(err)
	}
	return b
}

// finishWorkflows answers every gap question with "none" (or "me" for who), then runs the
// empty follow-up pass for each id.
func finishWorkflows(t *testing.T, ids ...string) {
	t.Helper()
	for i := 0; i < 60; i++ {
		c, out, e := run(t, nil, "interview", "next")
		if c != 0 {
			t.Fatal(e)
		}
		o := ivNext(t, out)
		if o.Done {
			break
		}
		a := "none"
		if strings.HasSuffix(o.Question.ID, ".who") {
			a = "me"
		}
		if c, _, e := run(t, nil, "interview", "answer", o.Question.ID, a); c != 0 {
			t.Fatal(e)
		}
	}
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_WORKFLOW_UNPROBED") {
		t.Fatal("done must wait for the follow-up pass", e)
	}
	for _, id := range ids {
		_ = os.WriteFile("none.json", []byte(`{"questions":[]}`), 0o644)
		if c, out, e := run(t, nil, "interview", "clarify", "--workflow", id, "--prompt"); c != 0 || !strings.Contains(out, "ONE of their workflows") {
			t.Fatal(out, e)
		}
		if c, _, e := run(t, nil, "interview", "clarify", "--workflow", id, "none.json"); c != 0 {
			t.Fatal(e)
		}
	}
}

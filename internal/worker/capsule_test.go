package worker

import (
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var update = flag.Bool("update", false, "rewrite golden files")

func golden(t *testing.T, name string, got []byte) {
	t.Helper()
	p := filepath.Join("testdata", name)
	if *update {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != string(got) {
		t.Fatalf("%s mismatch (go test -update):\n%s", name, got)
	}
}

func TestCapsuleMinimal(t *testing.T) {
	b, err := Capsule{TaskID: "t1", Attempt: 1, Description: "Add a health endpoint.", Role: "engineer",
		Workspace: "/repo", ArtifactsDir: "/repo/.factory/artifacts/r1", ResultPath: "/repo/.factory/runs/r1/result.json"}.Render()
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "capsule/minimal.golden", b)
}

func TestCapsuleFull(t *testing.T) {
	b, err := Capsule{TaskID: "t2", Attempt: 2, Description: "Post the launch note.", Intent: "Grow signups; never mislead.",
		Rubric: []string{"Under 280 chars", "Links the changelog"}, Lessons: []string{"Avoid hashtags."},
		Role: "writer", RoleBody: "You write short, concrete posts.", Workspace: "/clients/acme",
		ArtifactsDir: "/f/artifacts/r2", ResultPath: "/f/runs/r2/result.json", Checks: []string{"length", "links"},
		Skills: []CapsuleSkill{{Name: "pdf", Description: "Work with PDFs.", Path: "/f/kit/skills/anthropics__skills__pdf/SKILL.md", Scripts: []string{"/f/kit/skills/anthropics__skills__pdf/scripts/a.py", "/f/kit/skills/anthropics__skills__pdf/scripts/b.py"}}}}.Render()
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "capsule/full.golden", b)
}

func TestCapsuleReview(t *testing.T) {
	b, err := Capsule{TaskID: "p.plan-review", Attempt: 1, Description: "L1| Review plan p.", Role: "plan_reviewer",
		Workspace: "/tmp/ws", ArtifactsDir: "/f/artifacts/r3", ResultPath: "/f/runs/r3/result.json", Review: true}.Render()
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{`"effects"`, `"title"`, `"artifacts"`, "Conventional Commits"} {
		if strings.Contains(string(b), bad) {
			t.Fatalf("review capsule asks for %s:\n%s", bad, b)
		}
	}
	golden(t, "capsule/review.golden", b)
}

// A code capsule tells the worker it may report not_tested and risks; a review capsule does not.
func TestCapsuleAsksForNotTestedAndRisks(t *testing.T) {
	want := "- If you did not test something, or see a risk, add `\"not_tested\": [\"<one line each>\"]` and `\"risks\": [\"<one line each>\"]`"
	b, _ := Capsule{TaskID: "t1", Attempt: 1, Role: "engineer", Workspace: "/repo", ArtifactsDir: "/a", ResultPath: "/r/result.json"}.Render()
	if !strings.Contains(string(b), want) {
		t.Fatalf("code capsule lacks %q:\n%s", want, b)
	}
	b, _ = Capsule{TaskID: "p.plan-review", Attempt: 1, Role: "plan_reviewer", Workspace: "/ws", ArtifactsDir: "/a", ResultPath: "/r/result.json", Review: true}.Render()
	if strings.Contains(string(b), "not_tested") {
		t.Fatalf("review capsule asks for not_tested:\n%s", b)
	}
}

func TestCapsuleHistory(t *testing.T) {
	c := Capsule{TaskID: "p.plan", Attempt: 1, Description: "Plan it.", Role: "planner", Workspace: "/repo",
		ArtifactsDir: "/f/artifacts/r4", ResultPath: "/f/runs/r4/result.json",
		Skills:  []CapsuleSkill{{Name: "pdf", Description: "Work with PDFs.", Path: "/f/kit/skills/pdf/SKILL.md"}},
		History: "a.t1 | status=released | attempts=1 | error=none | pr=#7 | failed_gates=none\nb.t2 | status=blocked_human | attempts=3 | error=GATE_FAILED | pr=none | failed_gates=lint,test", HistoryNonce: "abc123def456"}
	b, err := c.Render()
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	if !(strings.Index(s, "## Skills") < strings.Index(s, "## Recent factory history") && strings.Index(s, "## Recent factory history") < strings.Index(s, "## Role:")) {
		t.Fatalf("history is not between Skills and Role:\n%s", s)
	}
	golden(t, "capsule/history.golden", b)
	c.History = ""
	b, err = c.Render()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "Recent factory history") {
		t.Fatalf("empty history rendered a section:\n%s", b)
	}
}

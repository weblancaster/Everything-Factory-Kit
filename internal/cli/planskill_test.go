package cli

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	shipped "github.com/weblancaster/Everything-Factory-Kit/SKILLS"
)

// capsuleForTask returns the capsule of the most recent run whose capsule names task id.
func capsuleForTask(t *testing.T, id string) (string, string) {
	t.Helper()
	g, _ := filepath.Glob(".factory/runs/*/capsule.md")
	for i := len(g) - 1; i >= 0; i-- {
		b, _ := os.ReadFile(g[i])
		if strings.HasPrefix(string(b), "# Task "+id+" ") {
			return string(b), filepath.Dir(g[i])
		}
	}
	t.Fatalf("no capsule for %s in %v", id, g)
	return "", ""
}

var skillPathRe = regexp.MustCompile(`(/[^\s` + "`" + `)]*efk-plan/SKILL\.md)`)

func assertPlanSkill(t *testing.T, capsule string) {
	t.Helper()
	if !strings.Contains(capsule, "## Skills") || !strings.Contains(capsule, "efk-plan") || !strings.Contains(capsule, planSkillDesc) {
		t.Fatalf("capsule lacks efk-plan:\n%s", capsule)
	}
	m := skillPathRe.FindStringSubmatch(capsule)
	if m == nil {
		t.Fatalf("no efk-plan SKILL.md path in capsule:\n%s", capsule)
	}
	if _, err := os.Stat(m[1]); err != nil {
		t.Fatalf("listed skill path missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(m[1]), "references", "review-checklist.md")); err != nil {
		t.Fatalf("references not copied: %v", err)
	}
}

func TestPlanCapsuleHasEfkPlan(t *testing.T) {
	plannerSetup(t, plannerScript)
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 1)
	capsule, _ := capsuleForTask(t, "ask-hello.plan")
	assertPlanSkill(t, capsule)
}

func TestPlanReviewCapsuleHasEfkPlan(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	daemonTicks(t, 1)
	capsule, _ := capsuleForTask(t, reviewTaskID("g1"))
	assertPlanSkill(t, capsule)
}

func TestProduceCapsuleNoEfkPlan(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	addGated(t, "g2")
	daemonTicks(t, 3)
	capsule, _ := capsuleForTask(t, "g2.a")
	if strings.Contains(capsule, "efk-plan") || strings.Contains(capsule, "## Intent") {
		t.Fatalf("PRODUCE capsule got planning context:\n%s", capsule)
	}
}

func TestPlanSkillDescMatchesFrontmatter(t *testing.T) {
	b, err := fs.ReadFile(shipped.FS, "efk-plan/SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "\ndescription: "+planSkillDesc+"\n") {
		t.Fatal("planSkillDesc differs from efk-plan/SKILL.md frontmatter")
	}
}

func TestPlanCapsuleIntent(t *testing.T) {
	plannerSetup(t, plannerScript)
	_ = os.WriteFile(".factory/intent.yaml", []byte("packs: [x]\ngoals: [ship weekly report]\nnever_without_me: [post publicly]\n"), 0o644)
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 1)
	capsule, _ := capsuleForTask(t, "ask-hello.plan")
	for _, w := range []string{"## Intent", "ship weekly report", "post publicly"} {
		if !strings.Contains(capsule, w) {
			t.Fatalf("capsule lacks %q:\n%s", w, capsule)
		}
	}
}

func TestPlanCapsuleNoIntentFile(t *testing.T) {
	plannerSetup(t, plannerScript)
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 1)
	capsule, _ := capsuleForTask(t, "ask-hello.plan")
	if strings.Contains(capsule, "## Intent") {
		t.Fatalf("Intent section without intent.yaml:\n%s", capsule)
	}
}

func TestIntentExcerptTruncates(t *testing.T) {
	d := t.TempDir()
	var b strings.Builder
	b.WriteString("packs: [x]\ngoals:\n")
	for i := 0; i < 200; i++ {
		b.WriteString("  - " + strings.Repeat("g", 40) + "\n")
	}
	_ = os.WriteFile(filepath.Join(d, "intent.yaml"), []byte(b.String()), 0o644)
	out := intentExcerpt(d)
	if len(out) > intentExcerptMax+len(intentTruncated) || !strings.HasSuffix(out, intentTruncated) {
		t.Fatalf("len=%d suffix=%q", len(out), out[len(out)-20:])
	}
	if intentExcerpt(t.TempDir()) != "" {
		t.Fatal("missing intent.yaml must give empty excerpt")
	}
	_ = os.WriteFile(filepath.Join(d, "intent.yaml"), []byte("goals: [x]\nbogus: 1\n"), 0o644) // invalid: unknown key
	if intentExcerpt(d) != "" {
		t.Fatal("invalid intent.yaml must give empty excerpt")
	}
}

// A packless intent, which is every new interview's, has no Packs line; an older intent's packs still show.
func TestIntentExcerptWithoutPacks(t *testing.T) {
	d := t.TempDir()
	_ = os.WriteFile(filepath.Join(d, "intent.yaml"), []byte("goals: [g1]\ncadence: daily\n"), 0o644)
	want := "- Goals:\n  - g1\n- Cadence: daily"
	if got := intentExcerpt(d); got != want || strings.Contains(got, "Packs") {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}
}

func TestIntentExcerptOrder(t *testing.T) {
	d := t.TempDir()
	_ = os.WriteFile(filepath.Join(d, "intent.yaml"), []byte("packs: [x]\ngoals: [g1]\nconstraints: [c1]\ncadence: daily\npack:\n  x: {b: two, a: one}\n"), 0o644)
	want := "- Packs: x\n- Goals:\n  - g1\n- Constraints:\n  - c1\n- Cadence: daily\n- x.a: one\n- x.b: two"
	if got := intentExcerpt(d); got != want {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}
}

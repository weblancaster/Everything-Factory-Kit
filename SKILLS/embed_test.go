package skills

import (
	"io/fs"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
)

func TestEveryNameHasSkillMD(t *testing.T) {
	for _, n := range Names {
		if _, err := fs.Stat(FS, n+"/SKILL.md"); err != nil {
			t.Fatalf("%s: %v", n, err)
		}
	}
}

func TestShippedSkillNamesDiscover(t *testing.T) {
	b, err := fs.ReadFile(FS, "efk/SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	a, d, i := strings.Index(s, "efk interview done"), strings.Index(s, "efk discover"), strings.Index(s, "efk init")
	if a < 0 || d < 0 || i < 0 || !(a < d && d < i) {
		t.Fatalf("quick path order: interview done=%d discover=%d init=%d", a, d, i)
	}
}

// The human must see every recommended tool and skill: the operator skill, its references, the
// setup guides and the reference all say to ask, how to record a no, and that init waits.
func TestDocsAskHumanAboutRecommendations(t *testing.T) {
	read := func(p string) string {
		t.Helper()
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	sk, _ := fs.ReadFile(FS, "efk/SKILL.md")
	op, _ := fs.ReadFile(FS, "efk/references/operator.md")
	errs, _ := fs.ReadFile(FS, "efk/references/errors.md")
	for name, c := range map[string]struct {
		text string
		want []string
	}{
		"efk/SKILL.md":               {string(sk), []string{"efk plan add .factory/workflows", "efk kit decline <id>", "undecided", "KIT_UNDECIDED", "one at a time", "never decide for them"}},
		"efk/references/operator.md": {string(op), []string{"efk kit decline <id>", "undecided", "KIT_UNDECIDED", "DISCOVER_REQUIRED"}},
		"efk/references/errors.md":   {string(errs), []string{"| `KIT_UNDECIDED`", "| `DISCOVER_REQUIRED`"}},
		"START-HERE.md":              {read("../START-HERE.md"), []string{"efk discover", "efk kit decline <id>", "KIT_UNDECIDED"}},
		"docs/reference.md": {read("../docs/reference.md"), []string{".factory/workflows/", "part<k>", "decline <id>", "| `DISCOVER_REQUIRED`", "| `KIT_UNDECIDED`",
			"| `KIT_NOT_SUGGESTED`", "| `KIT_INSTALLED`", "discover.json", "kit_declined"}},
	} {
		for _, w := range c.want {
			if !strings.Contains(c.text, w) {
				t.Errorf("%s lacks %q", name, w)
			}
		}
	}
	// Discover needs the interview's intent, and init needs discover: the walkthroughs keep that order.
	for _, p := range []string{"../START-HERE.md", "../docs/getting-started.md"} {
		s := read(p)
		a, d, i := strings.Index(s, "efk interview start"), strings.Index(s, "efk discover"), strings.Index(s, "efk init --from-intent")
		if a < 0 || d < 0 || i < 0 || !(a < d && d < i) {
			t.Errorf("%s order: interview=%d discover=%d init=%d", p, a, d, i)
		}
	}
}

func TestReferenceDocsDiscover(t *testing.T) {
	b, err := os.ReadFile("../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "| `discover") || !strings.Contains(string(b), "| `DISCOVER_NO_INTENT`") {
		t.Fatal("docs/reference.md lacks the discover verb or DISCOVER_NO_INTENT row")
	}
}

func TestDocsKitDiscovered(t *testing.T) {
	b, err := os.ReadFile("../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []string{"KIT_NOT_OFFICIAL", "KIT_FETCH_FAILED", "KIT_MCP_COMMAND_REQUIRED"} {
		if !strings.Contains(string(b), "| `"+c+"`") {
			t.Errorf("docs/reference.md lacks %s", c)
		}
	}
	sk, err := os.ReadFile("efk/SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(sk), "available after plan B") {
		t.Error("efk SKILL.md still says plan B")
	}
}

// AC-T24: the reference documents task dependencies.
func TestReferenceDocsDependsOn(t *testing.T) {
	b, err := os.ReadFile("../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"depends_on", "DEPENDENCY_CANCELLED"} {
		if !strings.Contains(string(b), s) {
			t.Errorf("docs/reference.md lacks %s", s)
		}
	}
}

// AC-11: the reference documents every routine verb and error.
func TestReferenceDocsRoutines(t *testing.T) {
	b, err := os.ReadFile("../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []string{"routine add <file", "routine edit <id>", "routine approve <id>", "routine pause <id>", "routine resume <id>",
		"routine list --json", "routine show <id> --json", "routine preview --schedule", "| `ROUTINE_INVALID`", "| `ROUTINE_EXISTS`", "| `ROUTINE_NOT_FOUND`",
		"The daemon never writes a yes on the human's behalf, except firings of a routine a human approved."} {
		if !strings.Contains(string(b), c) {
			t.Errorf("docs/reference.md lacks %q", c)
		}
	}
}

// planBanned keeps efk-plan generic: no pack- or vendor-specific playbooks.
var planBanned = []string{"hermes", "pennybot", "sdlc", "trading", "marketing", "robinhood", "linkedin"}

func TestEfkPlanAudits(t *testing.T) {
	sub, err := fs.Sub(FS, "efk-plan")
	if err != nil {
		t.Fatal(err)
	}
	a := kit.AuditSkill(sub)
	if !a.Pass || len(a.Warnings) > 0 || a.Name != "efk-plan" {
		t.Fatalf("audit: pass=%v name=%q reasons=%v warnings=%v", a.Pass, a.Name, a.Reasons, a.Warnings)
	}
}

func TestEfkPlanIsGeneric(t *testing.T) {
	n := 0
	err := fs.WalkDir(FS, "efk-plan", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		n++
		b, _ := fs.ReadFile(FS, p)
		low := strings.ToLower(string(b))
		for _, w := range planBanned {
			if strings.Contains(low, w) {
				t.Errorf("%s mentions %q", p, w)
			}
		}
		return nil
	})
	if err != nil || n < 4 {
		t.Fatalf("walk: %v files=%d", err, n)
	}
}

func TestEfkPlanExampleParses(t *testing.T) {
	b, err := fs.ReadFile(FS, "efk-plan/references/plan-format.md")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	const open = "```markdown\n"
	i := strings.Index(s, open)
	if i < 0 {
		t.Fatal("no ```markdown example")
	}
	body := s[i+len(open):]
	j := strings.Index(body, "\n```")
	if j < 0 {
		t.Fatal("unclosed example")
	}
	p, err := plan.Parse("weekly-summary.md", []byte(body[:j]), "engineer")
	if err != nil {
		t.Fatal(err)
	}
	if p.ID != "weekly-summary" || len(p.Tasks) != 3 || p.Tier != "REVIEWED" || len(p.Tasks[2].DependsOn) != 1 || p.Context == "" {
		t.Fatalf("id=%s tasks=%d tier=%s", p.ID, len(p.Tasks), p.Tier)
	}
}

func TestReferenceDocsInterviewWorkflow(t *testing.T) {
	b, err := os.ReadFile("../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []string{"interview workflow", "--pack sdlc", "WORKFLOW_INVALID", "INTERVIEW_NO_WORKFLOW", "INTENT_REQUIRED",
		"Workflow gaps", "clarify --workflow", "INTERVIEW_WORKFLOW_UNPROBED"} {
		if !strings.Contains(string(b), c) {
			t.Errorf("docs/reference.md lacks %q", c)
		}
	}
}

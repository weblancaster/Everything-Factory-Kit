package skills

import (
	"io/fs"
	"os"
	"strings"
	"testing"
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
		"The daemon approves nothing except firings of a routine a human approved."} {
		if !strings.Contains(string(b), c) {
			t.Errorf("docs/reference.md lacks %q", c)
		}
	}
}

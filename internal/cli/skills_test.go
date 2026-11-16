package cli

import (
	"path/filepath"
	"strings"
	"testing"
)

func skillsEnv(home string) map[string]string {
	return map[string]string{"HOME": home, "HERMES_HOME": "", "PATH": filepath.Join(home, "bin")}
}

func TestSkillsListInstallList(t *testing.T) {
	home := t.TempDir()
	Register("skills", Skills)
	c, out, e := run(t, skillsEnv(home), "skills", "list")
	if c != 0 || !strings.Contains(out, `"skills":["efk"]`) ||
		!strings.Contains(out, `{"id":"claude-code","dir":"`+filepath.Join(home, ".claude", "skills")+`","installed":false}`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	c, out, e = run(t, skillsEnv(home), "skills", "install", "--harness", "claude-code")
	if c != 0 || !strings.Contains(out, `"harness":"claude-code"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	c, out, e = run(t, skillsEnv(home), "skills", "list")
	if c != 0 || !strings.Contains(out, `{"id":"claude-code","dir":"`+filepath.Join(home, ".claude", "skills")+`","installed":true}`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

func TestSkillsInstallUnknownHarness(t *testing.T) {
	home := t.TempDir()
	Register("skills", Skills)
	c, out, e := run(t, skillsEnv(home), "skills", "install", "--harness", "bogus")
	if c == 0 || !strings.Contains(out+e, "HARNESS_UNKNOWN") {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

func TestSkillsUsage(t *testing.T) {
	Register("skills", Skills)
	if c, _, e := run(t, skillsEnv(t.TempDir()), "skills"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatalf("%d %s", c, e)
	}
}

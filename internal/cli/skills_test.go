package cli

import (
	"os"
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
	if c != 0 || !strings.Contains(out, `"skills":["efk","efk-plan"]`) ||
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

// An install from before efk-plan shipped is partial: listed as not installed, naming what is missing.
func TestSkillsListPartialInstall(t *testing.T) {
	home := t.TempDir()
	Register("skills", Skills)
	dir := filepath.Join(home, ".claude", "skills")
	if err := os.MkdirAll(filepath.Join(dir, "efk"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "efk", "SKILL.md"), []byte("x"), 0o644)
	c, out, e := run(t, skillsEnv(home), "skills", "list")
	if c != 0 || !strings.Contains(out, `{"id":"claude-code","dir":"`+dir+`","installed":false,"missing":["efk-plan"]}`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	_ = os.MkdirAll(filepath.Join(dir, "efk-plan"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "efk-plan", "SKILL.md"), []byte("x"), 0o644)
	c, out, e = run(t, skillsEnv(home), "skills", "list")
	if c != 0 || !strings.Contains(out, `{"id":"claude-code","dir":"`+dir+`","installed":true}`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

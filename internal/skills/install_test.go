package skills

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	shipped "github.com/weblancaster/Everything-Factory-Kit/SKILLS"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
)

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestDirPerHarness(t *testing.T) {
	home := "/h"
	cases := map[string]string{
		"claude-code": "/h/.claude/skills",
		"hermes":      "/h/.hermes/skills",
		"codex":       "/h/.agents/skills",
		"pi":          "/h/.pi/agent/skills",
		"antigravity": "",
	}
	for id, want := range cases {
		if got := Dir(id, home, env(nil)); got != want {
			t.Errorf("%s: got %q want %q", id, got, want)
		}
	}
	if got := Dir("hermes", home, env(map[string]string{"HERMES_HOME": "/x"})); got != "/x/skills" {
		t.Errorf("HERMES_HOME ignored: %q", got)
	}
}

func no(string) (string, error) { return "", os.ErrNotExist }
func none(string) bool          { return false }

func TestTargetsDetectedPlusPresent(t *testing.T) {
	got := Targets("auto", "/h", env(map[string]string{"HERMES_HOME": "/x"}), no, func(d string) bool { return d == "/h/.claude" })
	if strings.Join(got, ",") != "claude-code,hermes" {
		t.Fatalf("got %v", got)
	}
}

func TestTargetsFromPath(t *testing.T) {
	look := func(b string) (string, error) {
		if b == "claude" || b == "codex" {
			return "/bin/" + b, nil
		}
		return "", os.ErrNotExist
	}
	if got := Targets("auto", "/h", env(nil), look, none); strings.Join(got, ",") != "claude-code,codex" {
		t.Fatalf("got %v", got)
	}
}

// Desktop app: no harness env, minimal PATH; home dirs still find the harness.
func TestTargetsFromHomeDirsOnly(t *testing.T) {
	got := Targets("auto", "/h", env(nil), no, func(d string) bool { return d == "/h/.hermes" || d == "/h/.pi" })
	if strings.Join(got, ",") != "hermes,pi" {
		t.Fatalf("got %v", got)
	}
}

func TestTargetsExplicitAndNone(t *testing.T) {
	if got := Targets("none", "/h", env(map[string]string{"HERMES_HOME": "/x"}), no, none); len(got) != 0 {
		t.Fatalf("none: %v", got)
	}
	if got := Targets("pi,hermes", "/h", env(nil), no, none); strings.Join(got, ",") != "hermes,pi" {
		t.Fatalf("explicit: %v", got)
	}
}

func TestInstallRefusesUserOwnedDir(t *testing.T) {
	home := t.TempDir()
	mine := filepath.Join(home, ".claude", "skills", "efk")
	_ = os.MkdirAll(mine, 0o755)
	_ = os.WriteFile(filepath.Join(mine, "SKILL.md"), []byte("mine"), 0o644)
	res := Install([]string{"claude-code"}, home, env(nil))
	if !strings.Contains(res[0].Error, "SKILL_INSTALL_FAILED") {
		t.Fatalf("%+v", res)
	}
	if b, _ := os.ReadFile(filepath.Join(mine, "SKILL.md")); string(b) != "mine" {
		t.Fatal("user skill overwritten")
	}
}

func TestInstallCopiesAndReplaces(t *testing.T) {
	home := t.TempDir()
	stale := filepath.Join(home, ".claude", "skills", "efk", "old.md")
	_ = os.MkdirAll(filepath.Dir(stale), 0o755)
	_ = os.WriteFile(stale, []byte("x"), 0o644)
	_ = os.WriteFile(filepath.Join(filepath.Dir(stale), ".efk-managed"), nil, 0o644) // prior EFK install
	res := Install([]string{"claude-code", "antigravity"}, home, env(nil))
	if len(res) != 4 || res[0].Error != "" || res[1].Error != "" || res[2].Skipped == "" || res[3].Skipped == "" {
		t.Fatalf("%+v", res)
	}
	if _, err := os.Stat(filepath.Join(home, ".claude", "skills", "efk-plan", "SKILL.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(home, ".claude", "skills", "efk", "SKILL.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("stale file survived")
	}
}

func TestShippedSkillsPassAudit(t *testing.T) {
	for _, n := range shipped.Names {
		sub, _ := fs.Sub(shipped.FS, n)
		if a := kit.AuditSkill(sub); !a.Pass {
			t.Fatalf("%s: %v", n, a.Reasons)
		}
	}
}

func TestShippedSkillWarningRejected(t *testing.T) {
	md := "---\nname: x\ndescription: d\n---\n"
	err := auditShipped("x", fstest.MapFS{"SKILL.md": {Data: []byte(md)}, "run.py": {Data: []byte("print(1)")}})
	if err == nil || !strings.Contains(err.Error(), "SKILL_AUDIT_FAILED") && !strings.Contains(err.Error(), "script file") {
		t.Fatalf("%v", err)
	}
	if err := auditShipped("x", fstest.MapFS{"SKILL.md": {Data: []byte(md)}}); err != nil {
		t.Fatal(err)
	}
}

// efk-plan never touches a harness's own `plan` skill.
func TestInstallLeavesHarnessPlanSkill(t *testing.T) {
	home := t.TempDir()
	own := filepath.Join(home, ".claude", "skills", "plan", "SKILL.md")
	_ = os.MkdirAll(filepath.Dir(own), 0o755)
	_ = os.WriteFile(own, []byte("mine"), 0o644)
	for _, r := range Install([]string{"claude-code"}, home, env(nil)) {
		if r.Error != "" {
			t.Fatalf("%+v", r)
		}
	}
	if b, err := os.ReadFile(own); err != nil || string(b) != "mine" {
		t.Fatalf("plan skill changed: %q %v", b, err)
	}
}

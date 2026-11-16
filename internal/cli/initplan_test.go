package cli

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

func TestInitScaffoldsAndRefuses(t *testing.T) {
	t.Chdir(t.TempDir())
	gitT(t, "init", "-q", "-b", "trunk")
	gitT(t, "remote", "add", "origin", "git@github.com:acme/widget.git")
	_ = os.WriteFile(".gitignore", []byte("node_modules\n.factory\n"), 0o644)
	_ = os.WriteFile("go.mod", []byte("module x\n"), 0o644)
	Register("init", Init)
	c, out, e := run(t, nil, "init")
	if c != 0 {
		t.Fatal(e)
	}
	var res struct {
		Repo, Base string
		Added      []string `json:"gitignore_added"`
	}
	_ = json.Unmarshal([]byte(out), &res)
	if res.Repo != "acme/widget" || res.Base != "trunk" || len(res.Added) != 1 || res.Added[0] != ".worktrees/" {
		t.Fatalf("%s", out)
	}
	raw, _ := os.ReadFile(".factory/efk.yaml")
	for _, want := range []string{"repos: [acme/widget]", "base_branches: [trunk]", `test: "go test ./..."`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("missing %q:\n%s", want, raw)
		}
	}
	if strings.Contains(string(raw), "TOKEN") {
		t.Fatal("template mentions a token")
	}
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	if _, err := config.Load(".factory/efk.yaml", (&cfgEnv{reg: reg}).opts()); err != nil {
		t.Fatalf("scaffold does not validate: %v", err)
	}
	if c, _, e := run(t, nil, "init"); c == 0 || !strings.Contains(e, "FACTORY_EXISTS") {
		t.Fatalf("%d %s", c, e)
	}
}

func planSetup(t *testing.T) {
	t.Helper()
	workSetup(t, "")
	reg := effect.NewRegistry()
	Register("plan", Plan(reg))
	Register("task", TaskAdd(reg))
}

func TestPlanAddQueuesTasks(t *testing.T) {
	planSetup(t)
	_ = os.WriteFile("p.md", []byte("# Login\n\n## a: First\nDo a.\n\n## b: Second\n"), 0o644)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "x"}, "plan", "add", "p.md"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("%d %s", c, e)
	}
	t.Setenv("EFK_WORKER_TOKEN", "")
	c, out, e := run(t, nil, "plan", "add", "p.md")
	if c != 0 || !strings.Contains(out, `"queued":["p.a","p.b"]`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	tk := task(t, "p.a")
	if tk.Status != board.StatusQueued || tk.Role != "engineer" || tk.PlanID != "p" {
		t.Fatalf("%+v", tk)
	}
	if c, _, e := run(t, nil, "plan", "add", "p.md"); c == 0 || !strings.Contains(e, "PLAN_EXISTS") {
		t.Fatalf("%d %s", c, e)
	}
	c, out, _ = run(t, nil, "plan", "show", "p")
	if c != 0 || !strings.Contains(out, `"description":"First\nDo a."`) || !strings.Contains(out, `"status":"approved"`) {
		t.Fatal(out)
	}
	_ = os.WriteFile("q.md", []byte("## x\nrole: ghost\n"), 0o644)
	if c, _, e := run(t, nil, "plan", "add", "q.md"); c == 0 || !strings.Contains(e, "PLAN_INVALID") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestTaskAdd(t *testing.T) {
	planSetup(t)
	c, out, e := run(t, nil, "task", "add", "fix-1", "Fix the bug")
	if c != 0 || !strings.Contains(out, `"queued":["fix-1.do"]`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if c, _, _ := run(t, nil, "task", "add", "fix-1"); c == 0 {
		t.Fatal("usage accepted")
	}
}

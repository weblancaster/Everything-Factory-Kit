package cli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

func gitPath(t *testing.T) string {
	p, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git")
	}
	return p
}

func TestInitScaffoldsAndRefuses(t *testing.T) {
	t.Chdir(t.TempDir())
	gitT(t, "init", "-q", "-b", "trunk")
	gitT(t, "remote", "add", "origin", "git@github.com:acme/widget.git")
	_ = os.WriteFile(".gitignore", []byte("node_modules\n.factory\n"), 0o644)
	_ = os.WriteFile("go.mod", []byte("module x\n"), 0o644)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("init", Init(reg))
	bin := t.TempDir()
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte("#!/bin/sh\n"), 0o755)
	_ = os.WriteFile(filepath.Join(bin, "pi"), []byte("#!/bin/sh\n"), 0o755)
	_ = os.WriteFile(filepath.Join(bin, "hermes"), []byte("#!/bin/sh\n"), 0o755)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+filepath.Dir(gitPath(t)))
	clearHarnessEnv(t)
	t.Setenv("HERMES_HOME", "/tmp/h")
	if c, _, e := run(t, nil, "init", "--mode", "code"); c == 0 || !strings.Contains(e, "INTENT_REQUIRED") {
		t.Fatalf("bare init: %d %s", c, e)
	}
	if c, _, e := run(t, nil, "init", "--mode", "code", "--pack", "sdlc"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatalf("--pack must be gone: %d %s", c, e)
	}
	_ = os.MkdirAll(".factory", 0o755)
	_ = os.WriteFile(".factory/intent.yaml", []byte("packs: [sdlc]\ngoals: [x]\n"), 0o644)
	if c, _, e := run(t, nil, "init", "--mode", "code"); c == 0 || !strings.Contains(e, "INTENT_UNRECORDED") {
		t.Fatalf("hand-written intent: %d %s", c, e)
	}
	if _, err := os.Stat(".factory/efk.yaml"); err == nil {
		t.Fatal("efk.yaml written without an interview")
	}
	_ = os.Remove(".factory/intent.yaml")
	interviewDone(t, "")
	offlineDiscover(t)
	declineAll(t, ".factory")
	c, out, e := run(t, nil, "init", "--mode", "code")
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
	if !strings.Contains(out, `"detected_harness":"hermes"`) || strings.Contains(out, "harness_note") {
		t.Fatalf("%s", out)
	}
	raw, _ := os.ReadFile(".factory/efk.yaml")
	for _, want := range []string{"repos: [acme/widget]", "base_branches: [trunk]", `test: "go test ./..."`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("missing %q:\n%s", want, raw)
		}
	}
	c2, err := config.Parse("x", raw, config.Options{})
	if err != nil || c2.Roles["planner"].Stage != "PLAN" || c2.Roles["engineer"].Harness != "hermes" ||
		c2.Roles["reviewer"].Checks != "engineer" || c2.Roles["reviewer"].Harness == "hermes" {
		t.Fatalf("roles: %v\n%s", err, raw)
	}
	_ = os.WriteFile("wfi.yaml", []byte("packs: [sdlc]\ngoals: [x]\nworkflows: [{id: a, name: Ship a PR, trigger: on request, done_when: merged, steps: [{do: build}]}]\n"), 0o644)
	// --from-intent takes only bytes `efk interview done` recorded in that factory dir.
	if c, _, e := run(t, nil, "init", "--mode", "code", "--dir", "wf", "--from-intent", "wfi.yaml"); c == 0 || !strings.Contains(e, "INTENT_UNRECORDED") {
		t.Fatal(c, e)
	}
	wfi, _ := os.ReadFile("wfi.yaml")
	_ = os.MkdirAll("wf", 0o755)
	if _, err := recordIntent("wf", wfi); err != nil {
		t.Fatal(err)
	}
	// --from-intent compiles only after the human decided each efk discover recommendation.
	if c, _, e := run(t, nil, "init", "--mode", "code", "--dir", "wf", "--from-intent", "wfi.yaml"); c == 0 || !strings.Contains(e, "DISCOVER_REQUIRED") {
		t.Fatal(c, e)
	}
	_ = os.WriteFile("wf/intent.yaml", wfi, 0o644)
	declineAll(t, "wf")
	if c, _, e := run(t, nil, "init", "--mode", "code", "--dir", "wf", "--from-intent", "wfi.yaml"); c != 0 {
		t.Fatal(e)
	}
	if b, _ := os.ReadFile("wf/efk.yaml"); !strings.Contains(string(b), "# workflow: Ship a PR (on request)") {
		t.Fatalf("%s", b)
	}
	if strings.Contains(string(raw), "TOKEN") {
		t.Fatal("template mentions a token")
	}
	if _, err := config.Load(".factory/efk.yaml", (&cfgEnv{reg: reg}).opts()); err != nil {
		t.Fatalf("scaffold does not validate: %v", err)
	}
	if c, _, e := run(t, nil, "init", "--mode", "code"); c == 0 || !strings.Contains(e, "FACTORY_EXISTS") {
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
	unsetEnv(t, "EFK_WORKER_TOKEN")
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

// A repo that already ignores the runtime dirs some other way (e.g. `.factory/*`) must not get
// a duplicate block: init would dirty a tracked .gitignore for nothing.
func TestAppendGitignoreSkipsAlreadyIgnored(t *testing.T) {
	t.Chdir(t.TempDir())
	gitT(t, "init", "-q")
	_ = os.WriteFile(".gitignore", []byte(".factory/*\n!.factory/config/\n.worktrees/\n"), 0o644)
	added, err := appendGitignore(".gitignore", GitignoreLines)
	if err != nil || len(added) != 0 {
		t.Fatalf("added %v err %v", added, err)
	}
	if b, _ := os.ReadFile(".gitignore"); string(b) != ".factory/*\n!.factory/config/\n.worktrees/\n" {
		t.Fatalf("rewrote: %q", b)
	}
}

func TestInitAfterResetNeedsInterview(t *testing.T) {
	t.Chdir(t.TempDir())
	gitT(t, "init", "-q", "-b", "main")
	clearHarnessEnv(t)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("init", Init(reg))
	interviewDone(t, "")
	_ = os.RemoveAll(".factory/blobs") // what `efk reset` does without --keep-log (teardown.go)
	if c, _, e := run(t, nil, "init", "--mode", "code"); c == 0 || !strings.Contains(e, "INTENT_UNRECORDED") {
		t.Fatalf("%d %s", c, e)
	}
}

// initFixture is a git checkout with a GitHub origin, go.mod, the sdlc pack and fake harness
// binaries on PATH, inside a caller that looks like Hermes.
func initFixture(t *testing.T, bins ...string) {
	t.Helper()
	t.Chdir(t.TempDir())
	gitT(t, "init", "-q", "-b", "main")
	gitT(t, "remote", "add", "origin", "git@github.com:acme/widget.git")
	_ = os.WriteFile("go.mod", []byte("module x\n"), 0o644)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("init", Init(reg))
	bin := t.TempDir()
	for _, b := range bins {
		_ = os.WriteFile(filepath.Join(bin, b), []byte("#!/bin/sh\n"), 0o755)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+filepath.Dir(gitPath(t)))
	clearHarnessEnv(t)
	t.Setenv("HERMES_HOME", "/tmp/h")
	offlineDiscover(t)
}

// initEngineer runs init and returns its output and the compiled engineer harness.
func initEngineer(t *testing.T) (string, string) {
	t.Helper()
	declineAll(t, ".factory")
	c, out, e := run(t, nil, "init", "--mode", "code")
	if c != 0 {
		t.Fatal(e)
	}
	raw, _ := os.ReadFile(".factory/efk.yaml")
	cfg, err := config.Parse("x", raw, config.Options{})
	if err != nil {
		t.Fatalf("%v\n%s", err, raw)
	}
	return out, cfg.Roles["engineer"].Harness
}

func TestInitCallerHarnessNotOnPath(t *testing.T) {
	initFixture(t, "pi", "codex")
	interviewDone(t, "")
	out, eng := initEngineer(t)
	if eng != "pi" || !strings.Contains(out, `"harness_note":"hermes detected but not on PATH; using pi"`) {
		t.Fatalf("engineer %s: %s", eng, out)
	}
}

// With no supported harness on PATH at all, init still says the detected one was not used.
func TestInitCallerHarnessNoneOnPath(t *testing.T) {
	initFixture(t)
	interviewDone(t, "")
	out, _ := initEngineer(t)
	if !strings.Contains(out, `"harness_note":"hermes detected but not on PATH; `) {
		t.Fatalf("no harness_note: %s", out)
	}
}

func TestInitExplicitHarnessWins(t *testing.T) {
	initFixture(t, "hermes", "codex")
	interviewDone(t, "codex")
	out, eng := initEngineer(t)
	if eng != "codex" || strings.Contains(out, "harness_note") {
		t.Fatalf("engineer %s: %s", eng, out)
	}
}

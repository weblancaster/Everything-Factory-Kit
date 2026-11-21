package cli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// plannerScript is a fake planner harness: it writes plan.md in its artifacts dir and a result.
const plannerScript = `#!/bin/sh
printf 'id: hello
## a: Write out.txt
Create out.txt.
' > "$1/plan.md"
echo '{"summary":"planned","artifacts":["plan.md"]}' > "$2/result.json"
`

func plannerSetup(t *testing.T, script string) {
	t.Helper()
	reg, _ := daemonSetup(t, "AUTO")
	Register("ask", Ask(reg))
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	sp, _ := filepath.Abs("planner.sh")
	_ = os.WriteFile(sp, []byte(script), 0o755)
	pl := "  planner: {stage: PLAN, command: \"" + sp + " {artifacts_dir} {run_dir}\", env_allow: [PATH, HOME]}\n"
	s := strings.Replace(string(cfg), "roles:\n", "roles:\n"+pl, 1)
	_ = os.WriteFile(".factory/efk.yaml", []byte(s), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

func TestAskPlannerDraftNeedsApproval(t *testing.T) {
	plannerSetup(t, plannerScript)
	fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/5; fi; exit 0`)
	c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello")
	if c != 0 || !strings.Contains(out, `"ask-hello.plan"`) {
		t.Fatal(out, e)
	}
	for i := 0; i < 2; i++ {
		if c, out, e := run(t, nil, "daemon", "--once"); c != 0 {
			t.Fatal(out, e)
		}
	}
	if tk := task(t, "ask-hello.plan"); tk.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v", tk)
	}
	b := boardOf(t)
	if p := b.Plans["hello"]; p == nil || p.Status != "draft" {
		t.Fatalf("%+v", b.Plans)
	}
	if b.Tasks["hello.a"] != nil {
		t.Fatal("draft plan queued tasks without approval")
	}
	// The daemon never approves: more ticks change nothing.
	_, _, _ = run(t, nil, "daemon", "--once")
	if boardOf(t).Tasks["hello.a"] != nil {
		t.Fatal("daemon approved a plan")
	}
	if c, _, e := run(t, nil, "plan", "approve", "hello", "--confirm", "wrong"); c == 0 {
		t.Fatal("wrong token approved", e)
	}
	if c, out, e := run(t, nil, "plan", "approve", "hello", "--confirm", token(t, "plan:hello")); c != 0 || !strings.Contains(out, "hello.a") {
		t.Fatal(out, e)
	}
	if tk := task(t, "hello.a"); tk.Status != board.StatusQueued || tk.Role != "engineer" {
		t.Fatalf("%+v", tk)
	}
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "x"}, "plan", "reject", "hello", "--confirm", "x"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatal(e)
	}
}

func TestPlannerWithoutPlanFails(t *testing.T) {
	plannerSetup(t, "#!/bin/sh\necho '{\"summary\":\"x\"}' > \"$2/result.json\"\n")
	if c, _, e := run(t, nil, "ask", "something", "--id", "s"); c != 0 {
		t.Fatal(e)
	}
	_, _, _ = run(t, nil, "daemon", "--once")
	_, out, _ := run(t, nil, "daemon", "--once")
	if !strings.Contains(out, "PLAN_MISSING") {
		t.Fatal(out)
	}
	if len(boardOf(t).Plans) != 2 { // p (setup) + ask-s
		t.Fatal(boardOf(t).Plans)
	}
}

func TestAskNeedsPlanRole(t *testing.T) {
	reg, _ := daemonSetup(t, "AUTO")
	Register("ask", Ask(reg))
	if c, _, e := run(t, nil, "ask", "x"); c == 0 || !strings.Contains(e, "PLAN_ROLE_MISSING") {
		t.Fatal(e)
	}
}

func boardOf(t *testing.T) board.Board {
	t.Helper()
	Register("board", Board)
	_, out, _ := run(t, nil, "board")
	var b board.Board
	if err := json.Unmarshal([]byte(out), &b); err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPlannerRunsOutsideRepo(t *testing.T) {
	// The planner writes into its cwd and into the main checkout by absolute path.
	script := "#!/bin/sh\necho x > cwd.txt\npwd > \"$1/pwd\"\nprintf 'id: hi\\n## a: x\\n' > \"$1/plan.md\"\necho '{\"summary\":\"p\"}' > \"$2/result.json\"\n"
	plannerSetup(t, script)
	root, _ := filepath.Abs(".")
	if c, _, e := run(t, nil, "ask", "x", "--id", "hi"); c != 0 {
		t.Fatal(e)
	}
	_, out, _ := run(t, nil, "daemon", "--once")
	if _, err := os.Stat(filepath.Join(root, "cwd.txt")); err == nil {
		t.Fatal("planner ran in the repo root: ", out)
	}
	if b, _ := exec.Command("git", "worktree", "list").Output(); strings.Contains(string(b), "efk-plan-") {
		t.Fatalf("worktree left behind: %s", b)
	}
	// Now a planner that edits the main checkout by absolute path is failed.
	evil := strings.Replace(script, "echo x > cwd.txt", "echo x >> "+filepath.Join(root, ".gitignore"), 1)
	_ = os.WriteFile("planner.sh", []byte(evil), 0o755)
	if c, _, e := run(t, nil, "ask", "y", "--id", "hj"); c != 0 {
		t.Fatal(e)
	}
	_, out, _ = run(t, nil, "daemon", "--once")
	if !strings.Contains(out, "PLAN_TOUCHED_REPO") {
		t.Fatal(out)
	}
}

// B3 + B4: the ask- plan carries the request title; ids are unchanged and re-asking is PLAN_EXISTS.
func TestAskPlanCarriesRequestTitle(t *testing.T) {
	plannerSetup(t, plannerScript)
	req := "After I send a new request to start a plan the inbox shows a slug. Fix it."
	if c, out, e := run(t, nil, "ask", req); c != 0 || !strings.Contains(out, `"ask-after-i-send-a-new-request-to-start-a-pl.plan"`) {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	p, err := LoadPlan(b, (&cfgEnv{dir: ".factory"}).blobs(), "ask-after-i-send-a-new-request-to-start-a-pl")
	if err != nil || p.Title != "After I send a new request to start a plan the inbox shows…" {
		t.Fatalf("%q %v", p.Title, err)
	}
	if !strings.Contains(p.Tasks[0].Description, "# <short title>") {
		t.Fatal(p.Tasks[0].Description)
	}
	if c, _, e := run(t, nil, "ask", req); c == 0 || !strings.Contains(e, "PLAN_EXISTS") {
		t.Fatal("re-ask must be PLAN_EXISTS", e)
	}
}

func TestPlannerDepsRuleDocumentsDependsOn(t *testing.T) {
	if !strings.Contains(plannerDepsRule, "depends_on:") {
		t.Fatal(plannerDepsRule)
	}
}

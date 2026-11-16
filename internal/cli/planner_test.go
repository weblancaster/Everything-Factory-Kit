package cli

import (
	"encoding/json"
	"os"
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

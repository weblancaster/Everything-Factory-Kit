package cli

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// AC-12: a scheduled workflow runs on its schedule in a folder factory, clock injected. Interview
// fixture → efk init --mode folder → efk apply → efk routine add of the draft init wrote → the
// human approves it on Friday 2026-11-27 14:00Z, after that day's 08:30 New York slot → Monday's
// tick fires wf-scan-20261130T1330 and its worker writes into outputs/scan/ → verify holds the
// output → Tuesday's slot is skipped (previous run active: the output waits for the human, I-3)
// → the human approves the output → Wednesday's tick fires wf-scan-20261202T1330. No git runs.
func TestFolderRoutineE2E(t *testing.T) {
	root := folderInitSetupFrom(t, "scheduled")
	bin := os.Getenv("PATH")
	// The interview's harness (claude-code) produces; codex, another family, checks.
	_ = os.WriteFile(filepath.Join(bin, "claude"), []byte("#!/bin/sh\necho done > out.txt\necho '{\"summary\":\"wrote out.txt\"}' > \"$EFK_RESULT_PATH\"\n"), 0o755)
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte("#!/bin/sh\necho '{\"verdict\":\"PASS\",\"findings\":[]}' > \"$EFK_REVIEW_PATH\"\necho '{\"summary\":\"PASS\"}' > \"$EFK_RESULT_PATH\"\n"), 0o755)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+"/usr/bin"+string(os.PathListSeparator)+"/bin") // sh, echo, test
	t.Setenv("TZ", "America/Los_Angeles")
	git := refuseGit(t)
	if c, out, e := run(t, nil, "init", "--mode", "folder", "--test", "test -s out.txt", "--from-intent", ".factory/intent.yaml"); c != 0 || !strings.Contains(out, "efk routine add .factory/workflows/scan.routine.yaml") {
		t.Fatal(c, out, e)
	}
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	for v, f := range map[string]VerbFunc{"pending": Pending(reg), "apply": Apply(reg), "plan": Plan(reg), "board": Board,
		"daemon": Daemon(reg, sdlc.PRGates{}), "release": Release(reg, sdlc.PRGates{}), "approve": Approve(reg), "routine": Routine(reg)} {
		Register(v, f)
	}
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	if c, out, e := run(t, humanCLI, "routine", "add", ".factory/workflows/scan.routine.yaml"); c != 0 || !strings.Contains(out, `"status":"draft"`) {
		t.Fatal(c, out, e)
	}
	approved := time.Date(2026, 11, 27, 14, 0, 0, 0, time.UTC)
	routineNow = func() time.Time { return approved }
	t.Cleanup(func() { routineNow = nil })
	if c, _, e := run(t, humanCLI, "routine", "approve", "wf-scan", "--confirm", token(t, "routine:wf-scan")); c != 0 {
		t.Fatal(e)
	}
	if r := boardOf(t).Routines["wf-scan"]; r.Status != "approved" || r.CursorUnix != approved.Unix() || r.Timezone != "America/New_York" || r.Schedule != "30 8 * * 1-5" {
		t.Fatalf("%+v", r)
	}
	now := time.Date(2026, 11, 30, 13, 31, 0, 0, time.UTC)
	d, _ := newDaemon(t, reg, &now, nil)
	d.timeout = time.Minute
	tick := func() {
		t.Helper()
		if err := d.tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	// Monday: the first slot after the approval fires; the worker runs and verify holds its output.
	const first = "wf-scan-20261130T1330.s1"
	for i := 0; i < 6 && (boardOf(t).Tasks[first] == nil || task(t, first).Status != board.StatusVerifiedPass); i++ {
		tick()
	}
	b := boardOf(t)
	if len(b.Plans) != 1 || b.Plans["wf-scan-20261130T1330"] == nil || b.Plans["wf-scan-20261130T1330"].Status != "approved" {
		t.Fatalf("plans: %v", b.Plans)
	}
	tk := task(t, first)
	if tk.Status != board.StatusVerifiedPass || tk.Workflow != "scan" || filepath.Dir(tk.Workspace) != filepath.Join(root, "outputs", "scan") ||
		filepath.Base(tk.Workspace) != "20261130T133100Z-"+first {
		t.Fatalf("%+v", tk)
	}
	if out, err := os.ReadFile(filepath.Join(tk.Workspace, "out.txt")); err != nil || string(out) != "done\n" {
		t.Fatalf("%q %v", out, err)
	}
	// Tuesday: the output still waits for the human, so the slot is skipped, not queued.
	now = time.Date(2026, 12, 1, 13, 31, 0, 0, time.UTC)
	tick()
	if boardOf(t).Plans["wf-scan-20261201T1330"] != nil {
		t.Fatal("fired while the previous run waits for its output approval")
	}
	if _, out, _ := run(t, nil, "routine", "list"); !strings.Contains(out, `"last_skip_reason":"previous run active"`) || !strings.Contains(out, `"last_plan_id":"wf-scan-20261130T1330"`) {
		t.Fatal(out)
	}
	// The human approves the output; Wednesday's slot fires.
	if c, out, e := run(t, humanCLI, "approve", "output:"+first, "--confirm", token(t, "output:"+first)); c != 0 || !strings.Contains(out, `"latest":"outputs/scan/latest"`) {
		t.Fatal(c, out, e)
	}
	if got := task(t, first); got.Status != board.StatusReleased {
		t.Fatalf("%+v", got)
	}
	now = time.Date(2026, 12, 2, 13, 31, 0, 0, time.UTC)
	tick()
	b = boardOf(t)
	if b.Plans["wf-scan-20261202T1330"] == nil || b.Tasks["wf-scan-20261202T1330.s1"] == nil || b.Plans["wf-scan-20261201T1330"] != nil || len(b.Plans) != 2 {
		t.Fatalf("plans: %v", b.Plans)
	}
	if r := b.Routines["wf-scan"]; r.LastPlanID != "wf-scan-20261202T1330" || r.Status != "approved" {
		t.Fatalf("%+v", r)
	}
	if n := git.n(); n != 0 {
		t.Fatalf("%d git calls: %v", n, git.list())
	}
}

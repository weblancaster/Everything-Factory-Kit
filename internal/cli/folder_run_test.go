package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// folderRunToHeld walks the folder flow with git refused: a recorded interview,
// `efk init --mode folder` in a folder with no .git, apply, `efk plan add` of the workflow
// template (the plan reviewer passes it), then daemon ticks until the stub harness's out.txt in
// the task's run folder outputs/scan/<UTC>-wf-scan-p1.s1/ passed verify (verified_pass). It
// returns the folder, the task and the git call recorder.
func folderRunToHeld(t *testing.T) (string, board.Task, *gitCalls) {
	t.Helper()
	root := folderInitSetup(t)
	bin := os.Getenv("PATH")
	// The interview's harness (claude-code) produces; codex, another family, reviews the plan.
	_ = os.WriteFile(filepath.Join(bin, "claude"), []byte("#!/bin/sh\necho done > out.txt\necho '{\"summary\":\"wrote out.txt\"}' > \"$EFK_RESULT_PATH\"\n"), 0o755)
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte("#!/bin/sh\necho '{\"verdict\":\"PASS\",\"findings\":[]}' > \"$EFK_REVIEW_PATH\"\necho '{\"summary\":\"PASS\"}' > \"$EFK_RESULT_PATH\"\n"), 0o755)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+"/usr/bin"+string(os.PathListSeparator)+"/bin") // sh, echo, test
	git := refuseGit(t)
	if c, out, e := run(t, nil, "init", "--mode", "folder", "--test", "test -s out.txt", "--from-intent", ".factory/intent.yaml"); c != 0 {
		t.Fatal(c, out, e)
	}
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	for v, f := range map[string]VerbFunc{"pending": Pending(reg), "apply": Apply(reg), "plan": Plan(reg), "board": Board,
		"daemon": Daemon(reg, sdlc.PRGates{}), "release": Release(reg, sdlc.PRGates{}), "approve": Approve(reg)} {
		Register(v, f)
	}
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	if c, out, e := run(t, nil, "plan", "add", ".factory/workflows/scan.part1.plan.yaml"); c != 0 {
		t.Fatal(out, e)
	}
	const id = "wf-scan-p1.s1"
	for i := 0; i < 6 && (boardOf(t).Tasks[id] == nil || task(t, id).Status != board.StatusVerifiedPass); i++ {
		daemonOnce(t)
	}
	tk := task(t, id)
	if tk.Status != board.StatusVerifiedPass || tk.Workflow != "scan" || filepath.Dir(tk.Workspace) != filepath.Join(root, "outputs", "scan") ||
		!runFolderName.MatchString(filepath.Base(tk.Workspace)) || !strings.HasSuffix(tk.Workspace, "-"+id) {
		t.Fatalf("%+v", tk)
	}
	if b, err := os.ReadFile(filepath.Join(tk.Workspace, "out.txt")); err != nil || string(b) != "done\n" {
		t.Fatalf("%q %v", b, err)
	}
	return root, tk, git
}

// AC-6 (4a): the whole folder flow with git refused ends with the output held at verified_pass
// over more ticks; no git files appear and gitExec is called 0 times.
func TestFolderRunEndToEnd(t *testing.T) {
	_, tk, git := folderRunToHeld(t)
	for i := 0; i < 3; i++ {
		daemonOnce(t)
	}
	if got := task(t, tk.TaskID); got.Status != board.StatusVerifiedPass {
		t.Fatalf("not held: %+v", got)
	}
	if exists(".git") || exists(".gitignore") || exists(".worktrees") {
		t.Fatal("git files appeared")
	}
	if n := git.n(); n != 0 {
		t.Fatalf("%d git calls: %v", n, git.list())
	}
}

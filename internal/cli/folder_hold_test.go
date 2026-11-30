package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// AC-8: a folder factory's verified_pass is held: over three more ticks it stays verified_pass,
// is never skip-marked or released, the hold is logged once, and `efk release` refuses it.
func TestFolderDaemonHoldsVerifiedPass(t *testing.T) {
	reg, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	id := addWorkflowTask(t, "w", "scan")
	var logs bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &logs, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	for i := 0; i < 2; i++ { // produce, verify
		tickWait(t, d)
	}
	if tk := task(t, id); tk.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v\n%s", tk, logs.String())
	}
	for i := 0; i < 3; i++ {
		tickWait(t, d)
		if tk := task(t, id); tk.Status != board.StatusVerifiedPass {
			t.Fatalf("tick %d: %+v", i, tk)
		}
	}
	if len(d.skip) != 0 || count(&logs, `"step":"held"`) != 1 || count(&logs, `"step":"release"`) != 0 {
		t.Fatalf("skip %v\n%s", d.skip, logs.String())
	}
	c, _, e := run(t, nil, "release", id)
	if c == 0 || !strings.Contains(e, `"error_code":"FOLDER_MODE_APPROVE"`) {
		t.Fatal(c, e)
	}
	if tk := task(t, id); tk.Status != board.StatusVerifiedPass || len(boardOf(t).Effects) != 0 {
		t.Fatalf("%+v %v", tk, boardOf(t).Effects)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// AC-9: a folder factory inside a git repo leaves that repo alone: diagnostics runs no git or gh
// check, and uninstall removes only the factory dir (outputs/ stays) without touching the repo's
// efk/* branches, worktrees or .gitignore. No git runs.
func TestFolderFactoryInsideGitRepo(t *testing.T) {
	repo := t.TempDir()
	t.Chdir(repo)
	gitT(t, "init", "-q", "-b", "main")
	ignore := "# efk runtime state\n.factory/\n.worktrees/\n"
	_ = os.WriteFile(".gitignore", []byte(ignore), 0o644)
	commitAll(t)
	gitT(t, "branch", "efk/old")
	gitT(t, "worktree", "add", "-q", ".worktrees/t1", "-b", "efk/t1")
	before := map[string]string{"branches": gitT(t, "branch", "--list", "efk/*"), "worktrees": gitT(t, "worktree", "list", "--porcelain")}
	desk := filepath.Join(repo, "desk")
	_ = os.Mkdir(desk, 0o755)
	_, git := folderFactoryAt(t, desk, folderWorker, "test -s out.txt", "")
	id := addWorkflowTask(t, "w", "scan")
	daemonOnce(t)
	daemonOnce(t)
	if tk := task(t, id); tk.Status != board.StatusVerifiedPass || !strings.HasPrefix(tk.Workspace, filepath.Join(desk, "outputs", "scan")) {
		t.Fatalf("%+v", tk)
	}
	oldGH := diagGH
	diagGH = func() error { t.Error("gh auth status ran for a folder factory"); return nil }
	t.Cleanup(func() { diagGH = oldGH })
	_, out, _ := run(t, nil, "diagnostics")
	var rep DiagReport
	if err := json.Unmarshal([]byte(out), &rep); err != nil {
		t.Fatal(err, out)
	}
	rows := map[string]DiagCheck{}
	for _, c := range rep.Checks {
		rows[c.ID] = c
	}
	for _, id := range []string{"gh", "base_branch", "git_pin"} {
		if r := rows[id]; r.Status != diagOK || !strings.Contains(r.Detail, "folder factory") {
			t.Errorf("%s: %+v", id, r)
		}
	}
	if len(rep.Checks) != len(diagOrder) {
		t.Fatalf("%d rows", len(rep.Checks))
	}
	withService(t, "linux")
	registerTeardown(t)
	unsetEnv(t, "EFK_WORKER_TOKEN")
	unsetEnv(t, "EFK_RUN_ID")
	dry := preview(t, "uninstall")
	_, out, _ = run(t, nil, "uninstall")
	var plan struct {
		Actions []teardownAction `json:"actions"`
		Kept    []string         `json:"kept"`
	}
	if err := json.Unmarshal([]byte(out), &plan); err != nil || len(plan.Kept) != 1 {
		t.Fatalf("%v %s", err, out)
	}
	for _, a := range plan.Actions {
		if a.Op != "stop_service" && !(a.Op == "remove_path" && a.Path == ".factory") {
			t.Errorf("folder uninstall action %+v", a)
		}
	}
	if c, out, e := run(t, nil, "uninstall", "--confirm", dry.Token); c != 0 {
		t.Fatal(out, e)
	}
	if exists(".factory") || !exists(filepath.Join("outputs", "scan")) {
		t.Fatal("uninstall removed the wrong things")
	}
	if n := git.n(); n != 0 {
		t.Fatalf("%d git calls: %v", n, git.list())
	}
	t.Chdir(repo)
	b, _ := os.ReadFile(".gitignore")
	after := map[string]string{"branches": gitT(t, "branch", "--list", "efk/*"), "worktrees": gitT(t, "worktree", "list", "--porcelain")}
	if string(b) != ignore || after["branches"] != before["branches"] || after["worktrees"] != before["worktrees"] {
		t.Fatalf("repo changed:\n%q\n%v\n%v", b, before, after)
	}
}

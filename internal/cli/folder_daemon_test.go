package cli

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// folderWorker is a fake folder-factory worker: it writes out.txt in its run folder (its cwd)
// and a result.
const folderWorker = `echo done > out.txt && echo '{"summary":"did it"}' > {run_dir}/result.json`

// folderFactory is an applied folder factory (mode: folder) in a fresh folder with no git repo
// around it: role engineer runs workerCmd, gates.commands.test is gate, and extra is appended to
// efk.yaml. Every verb the folder flow uses is registered. From here on gitExec refuses and counts
// every git call. It returns the registry and the git call recorder.
func folderFactory(t *testing.T, workerCmd, gate, extra string) (*effect.Registry, *gitCalls) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(root))
	return folderFactoryAt(t, root, workerCmd, gate, extra)
}

// folderFactoryAt is folderFactory in folder root (which may sit inside a git repo).
func folderFactoryAt(t *testing.T, root, workerCmd, gate, extra string) (*effect.Registry, *gitCalls) {
	t.Helper()
	t.Chdir(root)
	git := refuseGit(t)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	for v, f := range map[string]VerbFunc{"pending": Pending(reg), "apply": Apply(reg), "plan": Plan(reg), "board": Board,
		"daemon": Daemon(reg, sdlc.PRGates{}), "approve": Approve(reg), "next": Next(reg), "verify": Verify(reg),
		"release": Release(reg, sdlc.PRGates{}), "ask": Ask(reg), "requeue": TaskVerb("requeue"),
		"diagnostics": Diagnostics(reg), "uninstall": Teardown("uninstall"), "reset": Teardown("reset")} {
		Register(v, f)
	}
	if err := os.MkdirAll(".factory", 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := "mode: folder\nroles:\n  engineer: {stage: PRODUCE, command: " + strconv.Quote(workerCmd) + ", env_allow: [PATH, HOME]}\n" +
		"gates:\n  commands:\n    test: " + strconv.Quote(gate) + "\n" + extra
	if err := os.WriteFile(".factory/efk.yaml", []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	return reg, git
}

// addWorkflowTask plans task <plan>.s1 for role engineer in workflow wf ("" = none).
func addWorkflowTask(t *testing.T, planID, wf string) string {
	t.Helper()
	y := "id: " + planID + "\ntier: AUTO\ntasks:\n  - {id: s1, role: engineer, description: write out.txt"
	if wf != "" {
		y += ", workflow: " + wf
	}
	_ = os.WriteFile(planID+".yaml", []byte(y+"}\n"), 0o644)
	if c, out, e := run(t, nil, "plan", "add", planID+".yaml"); c != 0 {
		t.Fatal(out, e)
	}
	return planID + ".s1"
}

func daemonOnce(t *testing.T) string {
	t.Helper()
	c, out, e := run(t, nil, "daemon", "--once")
	if c != 0 {
		t.Fatalf("daemon --once: %d %s %s", c, out, e)
	}
	return out
}

var runFolderName = regexp.MustCompile(`^20\d{6}T\d{6}Z-`)

// AC-10 + task 5: the daemon gives a folder task a new run folder outputs/<workflow>/<UTC>-<task>/
// (dashes kept), the worker writes its output there and is told so, and no git runs.
func TestFolderDaemonProducesInRunFolder(t *testing.T) {
	_, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	id := addWorkflowTask(t, "w", "morning-scan")
	daemonOnce(t)
	tk := task(t, id)
	root, _ := filepath.Abs(".")
	if tk.Status != board.StatusSubmitted || filepath.Dir(tk.Workspace) != filepath.Join(root, "outputs", "morning-scan") ||
		!runFolderName.MatchString(filepath.Base(tk.Workspace)) || !strings.HasSuffix(tk.Workspace, "-"+id) {
		t.Fatalf("%+v", tk)
	}
	if b, err := os.ReadFile(filepath.Join(tk.Workspace, "out.txt")); err != nil || string(b) != "done\n" {
		t.Fatalf("%q %v", b, err)
	}
	capsule, _ := os.ReadFile(filepath.Join(".factory", "runs", tk.RunID, "capsule.md"))
	if !strings.Contains(string(capsule), "this task's run folder") || strings.Contains(string(capsule), "Commit your work") ||
		strings.Contains(string(capsule), "previous attempt") {
		t.Fatalf("%s", capsule)
	}
	if n := git.n(); n != 0 {
		t.Fatalf("%d git calls: %v", n, git.list())
	}
	// A task of no workflow is filed under outputs/misc/.
	id2 := addWorkflowTask(t, "m", "")
	daemonOnce(t)
	if tk := task(t, id2); filepath.Dir(tk.Workspace) != filepath.Join(root, "outputs", "misc") {
		t.Fatalf("%+v", tk)
	}
}

// `efk next` in a folder factory claims a PRODUCE task only in that task's run folder.
func TestFolderNextNeedsRunFolder(t *testing.T) {
	_, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	id := addWorkflowTask(t, "w", "")
	if c, _, e := run(t, nil, "next", "--role", "engineer", "--task", id); c == 0 || !strings.Contains(e, "RUN_FOLDER_INVALID") {
		t.Fatal(c, e)
	}
	if tk := task(t, id); tk.Status != board.StatusQueued || tk.Workspace != "" || exists("out.txt") {
		t.Fatalf("%+v", tk)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// A run folder no claim took (the claim was refused) is removed again, so a claim refused on
// every tick leaves no empty folders.
func TestFolderUnclaimedRunFolderRemoved(t *testing.T) {
	folderFactory(t, folderWorker, "test -s out.txt", "limits:\n  min_free_disk_mb: 999999999\n")
	id := addWorkflowTask(t, "w", "scan")
	for i := 0; i < 2; i++ {
		if out := daemonOnce(t); !strings.Contains(out, "DISK_LOW") {
			t.Fatal(out)
		}
	}
	if entries, err := os.ReadDir(filepath.Join("outputs", "scan")); err != nil || len(entries) != 0 {
		t.Fatalf("%v %v", entries, err)
	}
	if tk := task(t, id); tk.Status != board.StatusQueued {
		t.Fatalf("%+v", tk)
	}
}

// A folder factory's planner runs in an empty temp folder, and one that edits the human's files
// fails with PLAN_TOUCHED_REPO; no git runs either way.
func TestFolderPlannerGuard(t *testing.T) {
	_, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	root, _ := filepath.Abs(".")
	script := "#!/bin/sh\necho x > cwd.txt\nprintf 'id: hi\\n## a: x\\n' > \"$1/plan.md\"\necho '{\"summary\":\"p\"}' > \"$2/result.json\"\n"
	sp := filepath.Join(root, ".factory", "planner.sh")
	_ = os.WriteFile(sp, []byte(script), 0o755)
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	pl := "  planner: {stage: PLAN, command: \"" + sp + " {artifacts_dir} {run_dir}\", env_allow: [PATH, HOME]}\n"
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(cfg), "roles:\n", "roles:\n"+pl, 1)), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "ask", "x", "--id", "hi"); c != 0 {
		t.Fatal(e)
	}
	out := daemonOnce(t)
	if exists(filepath.Join(root, "cwd.txt")) || strings.Contains(out, "PLAN_TOUCHED_REPO") {
		t.Fatal("planner ran in the factory folder: ", out)
	}
	evil := strings.Replace(script, "echo x > cwd.txt", "echo x >> "+filepath.Join(root, "notes.md"), 1)
	_ = os.WriteFile(sp, []byte(evil), 0o755)
	if c, _, e := run(t, nil, "ask", "y", "--id", "hj"); c != 0 {
		t.Fatal(e)
	}
	if out := daemonOnce(t); !strings.Contains(out, "PLAN_TOUCHED_REPO") || !strings.Contains(out, "factory folder") {
		t.Fatal(out)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

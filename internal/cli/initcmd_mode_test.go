package cli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// folderInitSetup is a fresh folder with no .git (and no git repo above it) holding a recorded
// workflow intent with every kit recommendation declined, and init registered. PATH holds fake
// harnesses only, so nothing can reach git but the gitExec seam. It returns the folder.
func folderInitSetup(t *testing.T) string {
	t.Helper()
	return folderInitSetupFrom(t, "workflow")
}

// folderInitSetupFrom is folderInitSetup with the compile package's <name>.intent.yaml.
func folderInitSetupFrom(t *testing.T, name string) string {
	t.Helper()
	intent, err := os.ReadFile("../compile/testdata/" + name + ".intent.yaml")
	if err != nil {
		t.Fatal(err)
	}
	repo, _ := discSetup(t, &cliSrc{fail: true})
	t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(repo))
	clearHarnessEnv(t)
	Register("kit", Kit(effect.NewRegistry()))
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("init", Init(reg))
	if err := os.WriteFile(".factory/intent.yaml", intent, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := recordIntent(".factory", intent); err != nil {
		t.Fatal(err)
	}
	for _, id := range discJSON(t).Undecided {
		if c, _, e := run(t, nil, "kit", "decline", id); c != 0 {
			t.Fatal(e)
		}
	}
	bin := t.TempDir()
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte("#!/bin/sh\n"), 0o755)
	_ = os.WriteFile(filepath.Join(bin, "claude"), []byte("#!/bin/sh\n"), 0o755)
	t.Setenv("PATH", bin)
	return repo
}

// A folder factory's outputs/ sits next to its factory folder, wherever init runs from.
func TestInitModeFolderOutputsBesideFactory(t *testing.T) {
	root := folderInitSetup(t)
	refuseGit(t)
	if err := os.Mkdir("sub", 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir("sub")
	c, out, e := run(t, nil, "init", "--mode", "folder", "--dir", "../.factory", "--from-intent", "../.factory/intent.yaml")
	if c != 0 {
		t.Fatal(c, out, e)
	}
	var res map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err, out)
	}
	if res["outputs"] != filepath.Join(root, "outputs") {
		t.Fatalf("outputs %v, want %s", res["outputs"], filepath.Join(root, "outputs"))
	}
}

// withInitStdin makes init's terminal check say tty and its stdin read input.
func withInitStdin(t *testing.T, tty bool, input string) {
	t.Helper()
	oldIn, oldTTY := initStdin, initStdinTTY
	initStdin, initStdinTTY = strings.NewReader(input), func() bool { return tty }
	t.Cleanup(func() { initStdin, initStdinTTY = oldIn, oldTTY })
}

// AC-2: `efk init --mode folder` in a folder with no .git compiles a folder factory and runs no git.
func TestInitModeFolder(t *testing.T) {
	root := folderInitSetup(t)
	git := refuseGit(t)
	c, out, e := run(t, nil, "init", "--mode", "folder", "--from-intent", ".factory/intent.yaml")
	if c != 0 {
		t.Fatal(c, out, e)
	}
	b, err := os.ReadFile(".factory/efk.yaml")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	if !strings.Contains(s, "\nmode: folder\n") {
		t.Fatalf("no mode: folder\n%s", s)
	}
	for _, l := range strings.Split(s, "\n") {
		if strings.HasPrefix(l, "sdlc:") || strings.Contains(l, "git.") || strings.Contains(l, "gh.") {
			t.Errorf("folder config line %q", l)
		}
	}
	if exists(".gitignore") || exists(".git") {
		t.Fatal("init touched git files")
	}
	if n := git.n(); n != 0 {
		t.Fatalf("%d git calls: %v", n, git.list())
	}
	var res map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err, out)
	}
	if res["mode"] != "folder" || res["outputs"] != filepath.Join(root, "outputs") {
		t.Fatalf("%v", res)
	}
	if g, _ := res["gates"].(map[string]any); g["test"] != "true" {
		t.Fatalf("gates %v", res["gates"])
	}
	for _, k := range []string{"repo", "base", "gitignore_added"} {
		if _, ok := res[k]; ok {
			t.Errorf("folder init reports %s: %v", k, res[k])
		}
	}
	if !exists(".factory/workflows/scan.part1.plan.yaml") {
		t.Fatal("workflow plan templates not written")
	}
}

// A folder factory inside a git repo ignores the repo: no git call, no .gitignore line.
func TestInitModeFolderInsideGitRepo(t *testing.T) {
	g := gitPath(t)
	folderInitSetup(t)
	if b, err := exec.Command(g, "init", "-q").CombinedOutput(); err != nil {
		t.Fatal(err, string(b))
	}
	git := refuseGit(t)
	if c, out, e := run(t, nil, "init", "--mode", "folder", "--test", "test -s shortlist.csv"); c != 0 {
		t.Fatal(c, out, e)
	}
	b, _ := os.ReadFile(".factory/efk.yaml")
	if exists(".gitignore") || git.n() != 0 || !strings.Contains(string(b), "    test: \"test -s shortlist.csv\"\n") {
		t.Fatalf("gitignore=%v git=%v\n%s", exists(".gitignore"), git.list(), b)
	}
}

// AC-3: no --mode and stdin not a terminal is MODE_REQUIRED, and nothing is written.
func TestInitModeRequired(t *testing.T) {
	folderInitSetup(t)
	withInitStdin(t, false, "folder\n")
	c, _, e := run(t, nil, "init")
	if c == 0 || !strings.Contains(e, `"error_code":"MODE_REQUIRED"`) || !strings.Contains(e, "--mode folder") {
		t.Fatal(c, e)
	}
	if exists(".factory/efk.yaml") || exists(".factory/workflows") {
		t.Fatal("init wrote files")
	}
	if c, _, e := run(t, nil, "init", "--mode", "git"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatal(c, e)
	}
}

// Without --mode on a terminal, init asks until the answer is code or folder; no answer is
// MODE_REQUIRED.
func TestInitModeAsksOnTerminal(t *testing.T) {
	folderInitSetup(t)
	withInitStdin(t, true, "")
	if c, _, e := run(t, nil, "init"); c == 0 || !strings.Contains(e, "MODE_REQUIRED") || !strings.Contains(e, modeQuestion) {
		t.Fatal(c, e)
	}
	withInitStdin(t, true, "maybe\n Folder \n")
	c, out, e := run(t, nil, "init")
	if c != 0 || strings.Count(e, modeQuestion) != 2 || !strings.Contains(e, "Answer code or folder.") {
		t.Fatal(c, out, e)
	}
	if b, _ := os.ReadFile(".factory/efk.yaml"); !strings.Contains(string(b), "\nmode: folder\n") {
		t.Fatalf("%s", b)
	}
	if !strings.HasPrefix(modeQuestion, "Mode? code (git repo, pull requests) / folder (plain files, you approve each output)") {
		t.Fatal(modeQuestion)
	}
}

// AC-4: --mode code outside a git repo is NOT_A_GIT_REPO, and nothing is written.
func TestInitModeCodeNeedsGitRepo(t *testing.T) {
	g := gitPath(t)
	folderInitSetup(t)
	t.Setenv("PATH", os.Getenv("PATH")+string(os.PathListSeparator)+filepath.Dir(g))
	c, _, e := run(t, nil, "init", "--mode", "code")
	if c == 0 || !strings.Contains(e, `"error_code":"NOT_A_GIT_REPO"`) {
		t.Fatal(c, e)
	}
	if exists(".factory/efk.yaml") || exists(".gitignore") || exists(".factory/workflows") {
		t.Fatal("init wrote files")
	}
}

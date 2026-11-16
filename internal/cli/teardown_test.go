package cli

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestStripGitignore(t *testing.T) {
	cases := []struct {
		in, want string
		changed  bool
	}{
		{"dist/\n# efk runtime state\n.factory/\n.worktrees/\nnode_modules/\n", "dist/\nnode_modules/\n", true},
		// The user's own .worktrees/ (above) stays; only the block's .factory/ goes. (This repo's real shape.)
		{"dist\n.worktrees/\n# efk runtime state\n.factory/\n", "dist\n.worktrees/\n", true},
		{".factory/\nbuild/\n", ".factory/\nbuild/\n", false}, // committed rule, no header: untouched
	}
	for _, c := range cases {
		got, changed := stripGitignore(c.in)
		if got != c.want || changed != c.changed {
			t.Errorf("stripGitignore(%q) = %q,%v; want %q,%v", c.in, got, changed, c.want, c.changed)
		}
	}
}

func teardownRepo(t *testing.T) string {
	t.Helper()
	t.Chdir(t.TempDir())
	gitT(t, "init", "-q", "-b", "main")
	gitT(t, "commit", "-q", "--allow-empty", "-m", "root")
	mustWrite(t, ".gitignore", "# efk runtime state\n.factory/\n.worktrees/\n")
	mustWrite(t, ".factory/efk.yaml", "name: demo\n")
	mustWrite(t, ".factory/intent.yaml", "packs: [sdlc]\n")
	mustWrite(t, ".factory/events.jsonl", "{}\n")
	mustWrite(t, ".factory/blobs/ab", "x")
	mustWrite(t, ".factory/runs/r1/pgid", "1")
	gitT(t, "worktree", "add", "-q", "-b", "efk/p1.t1", ".worktrees/p1.t1", "HEAD")
	return "."
}

func mustWrite(t *testing.T, p, s string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

func ops(as []teardownAction) []string {
	var s []string
	for _, a := range as {
		s = append(s, a.Op+" "+a.Path)
	}
	return s
}

var serviceFileForTest string

// withService points the service file at a temp HOME and fakes the service manager.
func withService(t *testing.T, goos string) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	old, oldOS := serviceRunner, serviceOS
	t.Cleanup(func() { serviceRunner, serviceOS = old, oldOS })
	serviceRunner = func(string, ...string) error { return nil }
	serviceOS = goos
	sp, err := serviceFor(".factory")
	if err != nil {
		t.Fatal(err)
	}
	serviceFileForTest = sp.File
	mustWrite(t, sp.File, "<plist/>")
}

func TestPlanTeardown(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	u, err := planTeardown(".factory", "uninstall", false)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"stop_service " + serviceFileForTest, "remove_worktree .worktrees/p1.t1",
		"delete_branch efk/p1.t1", "remove_path .worktrees", "remove_path .factory", "strip_gitignore .gitignore"}
	if !reflect.DeepEqual(ops(u), want) {
		t.Fatalf("uninstall plan\n got %v\nwant %v", ops(u), want)
	}
	for _, a := range u {
		if a.Note != "" {
			t.Fatalf("clean repo must have no notes: %+v", a)
		}
	}
	r, _ := planTeardown(".factory", "reset", false)
	wantR := []string{"stop_service " + serviceFileForTest, "remove_worktree .worktrees/p1.t1",
		"delete_branch efk/p1.t1", "remove_path .factory/blobs", "remove_path .factory/events.jsonl", "remove_path .factory/runs"}
	if !reflect.DeepEqual(ops(r), wantR) {
		t.Fatalf("reset plan\n got %v\nwant %v", ops(r), wantR)
	}
	k, _ := planTeardown(".factory", "reset", true) // --keep-log
	for _, a := range k {
		if a.Path == ".factory/events.jsonl" || a.Path == ".factory/blobs" {
			t.Fatal("--keep-log must keep events.jsonl and blobs")
		}
	}
}

func TestPlanTeardownNotInitialized(t *testing.T) {
	t.Chdir(t.TempDir())
	withService(t, "darwin")
	if _, err := planTeardown(".factory", "uninstall", false); err == nil || !strings.Contains(err.Error(), "NOT_INITIALIZED") {
		t.Fatalf("want NOT_INITIALIZED, got %v", err)
	}
}

func TestExecTeardownUninstall(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	as, _ := planTeardown(".factory", "uninstall", false)
	if err := execTeardown(".factory", as, false); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{".factory", ".worktrees", serviceFileForTest} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s still exists", p)
		}
	}
	if b := gitT(t, "branch", "--list", "efk/*"); strings.TrimSpace(b) != "" {
		t.Fatalf("branches left: %q", b)
	}
	if b, _ := os.ReadFile(".gitignore"); strings.Contains(string(b), ".factory") {
		t.Fatalf(".gitignore not stripped: %q", b)
	}
}

func TestExecTeardownResetKeepsConfig(t *testing.T) {
	teardownRepo(t)
	withService(t, "linux")
	as, _ := planTeardown(".factory", "reset", false)
	if err := execTeardown(".factory", as, false); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{".factory/efk.yaml", ".factory/intent.yaml"} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("reset removed %s", p)
		}
	}
	for _, p := range []string{".factory/events.jsonl", ".factory/blobs", ".factory/runs", serviceFileForTest} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s survived reset", p)
		}
	}
	if b, _ := os.ReadFile(".gitignore"); !strings.Contains(string(b), ".factory/") {
		t.Fatal("reset must keep .gitignore lines")
	}
}

func TestExecTeardownRefusesDirty(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	mustWrite(t, ".worktrees/p1.t1/wip.go", "package x\n")
	as, _ := planTeardown(".factory", "uninstall", false)
	err := execTeardown(".factory", as, false)
	if err == nil || !strings.Contains(err.Error(), "TEARDOWN_DIRTY") {
		t.Fatalf("want TEARDOWN_DIRTY, got %v", err)
	}
	if _, err := os.Stat(".factory/efk.yaml"); err != nil {
		t.Fatal("refusal must change nothing")
	}
	if err := execTeardown(".factory", as, true); err != nil { // --force
		t.Fatal(err)
	}
}

func TestExecTeardownRefusesUnpushed(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	gitT(t, "-C", ".worktrees/p1.t1", "commit", "-q", "--allow-empty", "-m", "wip")
	as, _ := planTeardown(".factory", "uninstall", false)
	found := false
	for _, a := range as {
		found = found || (a.Op == "delete_branch" && strings.Contains(a.Note, "unpushed: 1"))
	}
	if !found {
		t.Fatalf("no unpushed note: %+v", as)
	}
	if err := execTeardown(".factory", as, false); err == nil || !strings.Contains(err.Error(), "TEARDOWN_DIRTY") {
		t.Fatalf("want TEARDOWN_DIRTY, got %v", err)
	}
	if b := gitT(t, "branch", "--list", "efk/*"); b == "" {
		t.Fatal("refusal must keep the branch")
	}
}

func TestStrayWorktreeDirIgnored(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	if err := os.MkdirAll(".worktrees/junk", 0o755); err != nil {
		t.Fatal(err)
	}
	as, _ := planTeardown(".factory", "uninstall", false)
	for _, a := range as {
		if a.Path == ".worktrees/junk" {
			t.Fatalf("stray dir planned as worktree: %+v", as)
		}
	}
	if err := execTeardown(".factory", as, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(".worktrees"); !os.IsNotExist(err) {
		t.Fatal(".worktrees survived uninstall")
	}
}

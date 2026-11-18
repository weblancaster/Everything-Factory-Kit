package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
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
	sp, err := serviceFor(".factory", repoRoot(".factory"))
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
		"delete_branch efk/p1.t1", "remove_empty_dir .worktrees", "remove_path .factory", "strip_gitignore .gitignore"}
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
	// junk/ wasn't created by EFK: uninstall keeps it (and so .worktrees/) rather than guessing.
	if _, err := os.Stat(".worktrees/junk"); err != nil {
		t.Fatal("stray dir under .worktrees was deleted")
	}
	if _, err := os.Stat(".worktrees/p1.t1"); !os.IsNotExist(err) {
		t.Fatal("efk worktree survived uninstall")
	}
}

func registerTeardown(t *testing.T) {
	t.Helper()
	Register("reset", Teardown("reset"))
	Register("uninstall", Teardown("uninstall"))
	old := teardownLockWait
	teardownLockWait = 200 * time.Millisecond
	t.Cleanup(func() { teardownLockWait = old })
}

type dryRun struct {
	DryRun    bool   `json:"dry_run"`
	Token     string `json:"token"`
	Warning   string `json:"warning"`
	NextAfter string `json:"next_after"`
}

func preview(t *testing.T, mode string, extra ...string) dryRun {
	t.Helper()
	c, out, e := run(t, nil, append([]string{mode}, extra...)...)
	var d dryRun
	if c != 0 || json.Unmarshal([]byte(out), &d) != nil || !d.DryRun || len(d.Token) != 8 {
		t.Fatalf("bad dry run %d %q %s", c, out, e)
	}
	return d
}

func TestUninstallVerb(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	registerTeardown(t)
	withTTY(t, true)
	unsetEnv(t, "EFK_WORKER_TOKEN")
	unsetEnv(t, "EFK_RUN_ID")
	dry := preview(t, "uninstall")
	if dry.Warning != "" {
		t.Fatalf("service file exists, no warning expected: %q", dry.Warning)
	}
	if _, err := os.Stat(".factory/efk.yaml"); err != nil {
		t.Fatal("dry run changed files")
	}
	if c, _, e := run(t, nil, "uninstall", "--confirm", "deadbeef"); c == 0 || !strings.Contains(e, "TEARDOWN_STALE") {
		t.Fatalf("wrong token must fail: %s", e)
	}
	c, out, e := run(t, nil, "uninstall", "--confirm", dry.Token)
	if c != 0 || !strings.Contains(out, `"hint"`) {
		t.Fatalf("confirm: %s %s", out, e)
	}
	if _, err := os.Stat(".factory"); !os.IsNotExist(err) {
		t.Fatal(".factory survived uninstall")
	}
}

func TestResetVerbSaysReapply(t *testing.T) {
	teardownRepo(t)
	withService(t, "linux")
	registerTeardown(t)
	withTTY(t, true)
	unsetEnv(t, "EFK_WORKER_TOKEN")
	unsetEnv(t, "EFK_RUN_ID")
	if d := preview(t, "reset"); !strings.Contains(d.NextAfter, "efk apply") {
		t.Fatalf("reset must say re-apply: %+v", d)
	}
	if d := preview(t, "reset", "--keep-log"); d.NextAfter != "" {
		t.Fatalf("--keep-log keeps applied settings: %+v", d)
	}
	_ = os.Remove(serviceFileForTest)
	if d := preview(t, "reset"); !strings.Contains(d.Warning, "renamed the folder") {
		t.Fatalf("no service file must warn: %+v", d)
	}
}

func TestTeardownRefusesSubfolder(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	registerTeardown(t)
	unsetEnv(t, "EFK_WORKER_TOKEN")
	unsetEnv(t, "EFK_RUN_ID")
	mustWrite(t, "sub/.factory/efk.yaml", "x")
	t.Chdir("sub")
	if c, _, e := run(t, nil, "uninstall"); c == 0 || !strings.Contains(e, "TEARDOWN_NOT_ROOT") {
		t.Fatalf("want TEARDOWN_NOT_ROOT, got %d %s", c, e)
	}
}

func TestTeardownRefusesWorkerAndRunningDaemon(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	registerTeardown(t)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": ""}, "reset"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("worker: %s", e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	unsetEnv(t, "EFK_RUN_ID")
	withTTY(t, true)
	_ = os.Remove(serviceFileForTest) // a daemon not started by the service
	dry := preview(t, "reset")
	if err := os.MkdirAll(".factory/locks", 0o755); err != nil {
		t.Fatal(err)
	}
	l, err := lock.Acquire(context.Background(), ".factory/locks/daemon.lock")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Release() }()
	start := time.Now()
	if c, _, e := run(t, nil, "reset", "--confirm", dry.Token); c == 0 || !strings.Contains(e, "DAEMON_RUNNING") {
		t.Fatalf("running daemon: %s", e)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("lock wait too long")
	}
	if _, err := os.Stat(".factory/events.jsonl"); err != nil {
		t.Fatal("refusal must change nothing")
	}
}

func TestTeardownStopsServiceBeforeLock(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	registerTeardown(t)
	withTTY(t, true)
	unsetEnv(t, "EFK_WORKER_TOKEN")
	unsetEnv(t, "EFK_RUN_ID")
	var calls []string
	serviceRunner = func(n string, a ...string) error { calls = append(calls, n+" "+strings.Join(a, " ")); return nil }
	dry := preview(t, "reset")
	if c, _, e := run(t, nil, "reset", "--confirm", dry.Token); c != 0 {
		t.Fatalf("reset: %s", e)
	}
	if len(calls) == 0 || !strings.HasPrefix(calls[0], "launchctl unload") {
		t.Fatalf("calls %v", calls)
	}
	if _, err := os.Stat(serviceFileForTest); !os.IsNotExist(err) {
		t.Fatal("service file survived")
	}
}

// Review #316: a missing base ref must fail closed (block without --force), not report 0 unpushed.
func TestUnpushedFailsClosedWhenBaseMissing(t *testing.T) {
	t.Chdir(t.TempDir())
	withService(t, "darwin")
	gitT(t, "init", "-q", "-b", "master")
	gitT(t, "commit", "-q", "--allow-empty", "-m", "root")
	gitT(t, "branch", "efk/x")
	gitT(t, "checkout", "-q", "efk/x")
	gitT(t, "commit", "-q", "--allow-empty", "-m", "only here")
	gitT(t, "checkout", "-q", "--detach", "master")
	mustWrite(t, ".factory/efk.yaml", "name: demo\n")
	as, err := planTeardown(".factory", "uninstall", false)
	if err != nil {
		t.Fatal(err)
	}
	if err := execTeardown(".factory", as, false); err == nil || !strings.Contains(err.Error(), "TEARDOWN_DIRTY") {
		t.Fatalf("want TEARDOWN_DIRTY for unverifiable branch, got %v (plan %v)", err, as)
	}
	if out := gitT(t, "branch", "--list", "efk/x"); out == "" {
		t.Fatal("branch deleted")
	}
}

// Review #316: only efk/* worktrees are EFK's; a user worktree and user files under .worktrees stay.
func TestUninstallLeavesUserWorktreesAndFiles(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	gitT(t, "worktree", "add", "-q", "-b", "feature/foo", ".worktrees/mine", "HEAD")
	mustWrite(t, ".worktrees/notes.txt", "mine\n")
	as, _ := planTeardown(".factory", "uninstall", false)
	for _, a := range as {
		if strings.Contains(a.Path, "mine") || a.Path == ".worktrees" && a.Op == "remove_path" {
			t.Fatalf("plan touches user content: %+v", a)
		}
	}
	if err := execTeardown(".factory", as, false); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{".worktrees/mine", ".worktrees/notes.txt"} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("%s removed", p)
		}
	}
	if _, err := os.Stat(".worktrees/p1.t1"); !os.IsNotExist(err) {
		t.Fatal("efk worktree survived")
	}
}

// Review #316: --dir must point at a real factory (efk.yaml) and never at the repo root.
func TestTeardownRefusesNonFactoryDir(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	mustWrite(t, "docs/a.md", "x")
	for _, d := range []string{"docs", "."} {
		if _, err := planTeardown(d, "reset", false); err == nil || !strings.Contains(err.Error(), "NOT_INITIALIZED") {
			t.Fatalf("--dir %s: want NOT_INITIALIZED, got %v", d, err)
		}
	}
	mustWrite(t, "efk.yaml", "name: x\n") // even with efk.yaml, the repo root itself is refused
	if _, err := planTeardown(".", "uninstall", false); err == nil {
		t.Fatal("--dir . must be refused")
	}
}

// The launchd plist is well-formed XML: it starts with the XML declaration (html/template
// escaped it to "&lt;?xml", which launchd rejects) and special characters in paths are escaped.
func TestDaemonInstallPlistIsValidXML(t *testing.T) {
	root := filepath.Join(t.TempDir(), "a&b <c>")
	if err := os.MkdirAll(filepath.Join(root, ".factory"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir(root)
	mustWrite(t, ".factory/efk.yaml", "x: 1\n")
	withService(t, "darwin")
	if err := daemonService([]string{"install"}, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(serviceFileForTest)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(b, []byte(`<?xml version="1.0" encoding="UTF-8"?>`)) {
		t.Fatalf("plist does not start with the XML declaration: %.60q", b)
	}
	d := xml.NewDecoder(bytes.NewReader(b))
	d.Strict = true
	var strs []string
	for {
		tok, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("plist is not well-formed XML: %v", err)
		}
		if c, ok := tok.(xml.CharData); ok {
			strs = append(strs, string(c))
		}
	}
	if !strings.Contains(strings.Join(strs, "\n"), root) {
		t.Fatalf("decoded plist lacks the repo path %q", root)
	}
}

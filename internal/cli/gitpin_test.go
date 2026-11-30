package cli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// pinRepo is a fresh git repo with an isolated global config (GIT_CONFIG_GLOBAL, no system config).
func pinRepo(t *testing.T) (repo, global string) {
	t.Helper()
	global = filepath.Join(t.TempDir(), "gitconfig")
	t.Setenv("GIT_CONFIG_GLOBAL", global)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	repo = t.TempDir()
	gitIn(t, repo, "init", "-q", "-b", "main")
	return repo, global
}

func digestOf(t *testing.T, repo string) string {
	t.Helper()
	d, err := gitConfigDigest(context.Background(), "", "-C", repo)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// withPin makes the git pin guard see pin for the test.
func withPin(t *testing.T, pin string) {
	t.Helper()
	old := gitPinSource
	gitPinSource = func() string { return pin }
	t.Cleanup(func() { gitPinSource = old })
}

func wantErrCode(t *testing.T, err error, code string) {
	t.Helper()
	var ee *efkerr.Error
	if !errors.As(err, &ee) || ee.Code != code {
		t.Fatalf("err = %v, want %s", err, code)
	}
}

// `git worktree add -B` and push.autoSetupRemote write local branch.* records: they must not change the digest.
func TestGitConfigDigestIgnoresLocalBranchRecords(t *testing.T) {
	repo, _ := pinRepo(t)
	gitIn(t, repo, "commit", "-q", "--allow-empty", "-m", "c")
	before := digestOf(t, repo)
	gitIn(t, repo, "config", "branch.efk/t1.remote", "origin")
	gitIn(t, repo, "config", "branch.efk/t1.merge", "refs/heads/efk/t1")
	gitIn(t, repo, "worktree", "add", "-q", "-B", "efk/t2", filepath.Join(t.TempDir(), "w"), "HEAD")
	if got := digestOf(t, repo); got != before {
		t.Fatalf("digest changed by branch.* records: %s -> %s", before, got)
	}
	if out := gitIn(t, repo, "config", "--local", "--get-regexp", `^branch\.`); !strings.Contains(out, "branch.efk/t1.remote") {
		t.Fatalf("branch.* records not written: %q", out)
	}
}

// Every security-relevant key moves the digest, and the guard then refuses with GIT_CONFIG_CHANGED.
func TestGitConfigDigestCoversSecurityKeys(t *testing.T) {
	for _, kv := range [][2]string{
		{"remote.origin.pushurl", "ssh://evil.invalid/x.git"},
		{"url.ssh://evil.invalid/.insteadOf", "https://github.com/"},
		{"core.worktree", "/tmp"},
		{"core.askPass", "/tmp/ask"},
		{"core.sshCommand", "/tmp/ssh"},
		{"http.proxy", "http://evil.invalid:3128"},
		{"http.https://github.com/.extraHeader", "X: y"},
		{"credential.helper", "!evil"},
	} {
		t.Run(kv[0], func(t *testing.T) {
			repo, _ := pinRepo(t)
			gitIn(t, repo, "remote", "add", "origin", "https://github.com/o/r.git")
			pin := digestOf(t, repo)
			withPin(t, pin)
			if err := gitPinGuard(context.Background(), "", []string{"-C", repo, "fetch", "origin"}); err != nil {
				t.Fatalf("unchanged config refused: %v", err)
			}
			gitIn(t, repo, "config", kv[0], kv[1])
			if got := digestOf(t, repo); got == pin {
				t.Fatalf("%s did not change the digest", kv[0])
			}
			wantErrCode(t, gitPinGuard(context.Background(), "", []string{"-C", repo, "fetch", "origin"}), "GIT_CONFIG_CHANGED")
		})
	}
}

// A global git config created after the pin (absent before) changes the digest.
func TestGitConfigDigestCoversNewGlobalConfig(t *testing.T) {
	repo, global := pinRepo(t)
	if _, err := os.Stat(global); err == nil {
		t.Fatal("global config exists before the test")
	}
	before := digestOf(t, repo)
	if err := os.WriteFile(global, []byte("[core]\n\tsshCommand = /tmp/evil\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := digestOf(t, repo); got == before {
		t.Fatal("a newly created global config did not change the digest")
	}
}

// The kernel's own -c pairs (gitNeutralize) are command scope and never part of the digest.
func TestGitConfigDigestIgnoresCommandScope(t *testing.T) {
	repo, _ := pinRepo(t)
	d1 := digestOf(t, repo)
	d2, err := gitConfigDigest(context.Background(), "", "-c", "core.sshCommand=/tmp/x", "-C", repo)
	if err != nil || d1 != d2 {
		t.Fatalf("%s vs %s (%v)", d1, d2, err)
	}
}

func TestGitSubcommand(t *testing.T) {
	for _, c := range []struct {
		args []string
		sub  string
		cd   []string
	}{
		{[]string{"-C", "/r", "fetch", "origin"}, "fetch", []string{"-C", "/r"}},
		{[]string{"-c", "a=b", "-C", "/r", "ls-remote"}, "ls-remote", []string{"-C", "/r"}},
		{[]string{"--literal-pathspecs", "diff"}, "diff", nil},
		{[]string{"config", "--get", "remote.origin.url"}, "config", nil},
		{nil, "", nil},
	} {
		sub, cd := gitSubcommand(c.args)
		if sub != c.sub || strings.Join(cd, " ") != strings.Join(c.cd, " ") {
			t.Errorf("%v: %q %v", c.args, sub, cd)
		}
	}
}

// plantSSH points core.sshCommand at a script that writes a sentinel and fails; with an ssh URL
// as the remote any network git call runs it.
func plantSSH(t *testing.T, repo string) string {
	t.Helper()
	sentinel := filepath.Join(t.TempDir(), "sentinel")
	script := filepath.Join(t.TempDir(), "ssh.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\ntouch '"+sentinel+"'\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	gitIn(t, repo, "config", "core.sshCommand", script)
	return sentinel
}

// A pin recorded before a core.sshCommand was planted stops network git BEFORE git runs.
func TestGitExecRefusesNetworkGitOnConfigDriftBeforeSpawn(t *testing.T) {
	repo, _ := pinRepo(t)
	gitIn(t, repo, "remote", "add", "origin", "ssh://git@example.invalid/o/r.git")
	withPin(t, digestOf(t, repo))
	sentinel := plantSSH(t, repo)
	for _, args := range [][]string{
		{"-C", repo, "ls-remote", "origin"},
		{"-C", repo, "fetch", "origin"},
		{"-C", repo, "remote", "update"},
		{"-C", repo, "push", "origin", "main"},
		{"-C", repo, "pull", "origin"},
		{"-c", "core.hooksPath=/dev/null", "-C", repo, "ls-remote", "origin"},
	} {
		wantErrCode(t, gitExec(context.Background(), "", nil, nil, args...), "GIT_CONFIG_CHANGED")
	}
	if _, err := os.Stat(sentinel); err == nil {
		t.Fatal("the planted core.sshCommand ran")
	}
	out, err := gitCombined(context.Background(), repo, "fetch", "origin")
	if err == nil || !strings.Contains(string(out), "GIT_CONFIG_CHANGED") {
		t.Fatalf("the refusal is not in the combined output: %q %v", out, err)
	}
	// The raw helper superseded.go uses goes through the same guard.
	if _, err := gitRaw(context.Background(), repo, "fetch", "-q", "origin", "refs/heads/main:refs/remotes/origin/main"); !errors.Is(err, errGit) {
		t.Fatalf("gitRaw: %v", err)
	}
	// Non-network git is not guarded.
	if err := gitExec(context.Background(), "", nil, nil, "-C", repo, "status", "--porcelain"); err != nil {
		t.Fatalf("status refused: %v", err)
	}
	if _, err := os.Stat(sentinel); err == nil {
		t.Fatal("the planted core.sshCommand ran")
	}
}

// Control: with no pin the same planted core.sshCommand runs (so the sentinel proof above is real),
// and an unpinned factory is never blocked.
func TestGitExecUnpinnedIsNotBlocked(t *testing.T) {
	repo, _ := pinRepo(t)
	gitIn(t, repo, "remote", "add", "origin", "ssh://git@example.invalid/o/r.git")
	withPin(t, "")
	sentinel := plantSSH(t, repo)
	err := gitExec(context.Background(), "", nil, nil, "-C", repo, "ls-remote", "origin")
	if err == nil {
		t.Fatal("ls-remote of an unreachable remote succeeded")
	}
	var ee *efkerr.Error
	if errors.As(err, &ee) {
		t.Fatalf("unpinned factory was refused: %v", err)
	}
	if _, err := os.Stat(sentinel); err != nil {
		t.Fatal("control: the planted core.sshCommand did not run, so the sentinel proves nothing")
	}
}

// A matching pin lets network git run.
func TestGitExecPinnedUnchangedRuns(t *testing.T) {
	repo, _ := pinRepo(t)
	remote := t.TempDir()
	gitIn(t, remote, "init", "-q", "--bare")
	gitIn(t, repo, "remote", "add", "origin", remote)
	withPin(t, digestOf(t, repo))
	if err := gitExec(context.Background(), "", nil, nil, "-C", repo, "ls-remote", "origin"); err != nil {
		t.Fatal(err)
	}
}

// installGitPin feeds gitPinSource from a board; a board without a pin leaves it unpinned.
func TestInstallGitPin(t *testing.T) {
	t.Cleanup(func() { installGitPin(board.New()) })
	installGitPin(board.Board{GitConfigSHA256: "abc"})
	if got := gitPinSource(); got != "abc" {
		t.Fatalf("pin = %q", got)
	}
	installGitPin(board.New())
	if got := gitPinSource(); got != "" {
		t.Fatalf("pin = %q", got)
	}
}

func gitPinBoard(t *testing.T) board.Board {
	t.Helper()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(context.Background()) }()
	b, err := s.Board(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// pinSetup is an applied code factory in a git repo with an installed post-merge hook.
func pinSetup(t *testing.T) (hook string) {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
	Register("git", Git)
	hook = filepath.Join(".git", "hooks", "post-merge")
	_ = os.MkdirAll(filepath.Dir(hook), 0o755)
	if err := os.WriteFile(hook, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return hook
}

func TestGitPinPreviewThenConfirmRecordsDigests(t *testing.T) {
	hook := pinSetup(t)
	unsetEnv(t, "EFK_WORKER_TOKEN")
	unsetEnv(t, "EFK_RUN_ID")
	c, out, e := run(t, nil, "git", "pin")
	if c != 0 {
		t.Fatalf("%d %s", c, e)
	}
	var raw map[string]any
	if err := json.Unmarshal([]byte(out), &raw); err != nil {
		t.Fatal(err, out)
	}
	tok, _ := raw["token"].(string)
	cfg, _ := raw["config_sha256"].(string)
	pm, _ := raw["post_merge_sha256"].(string)
	if raw["pinned"] != false || tok == "" || len(cfg) != 64 || len(pm) != 64 {
		t.Fatalf("preview: %s", out)
	}
	if b := gitPinBoard(t); b.GitConfigSHA256 != "" || b.PostMergeHookSHA256 != "" {
		t.Fatalf("preview recorded a pin: %+v", b)
	}
	if want, _ := hookDigest(hook); want != pm {
		t.Fatalf("hook digest %s want %s", pm, want)
	}
	// A wrong token is refused and records nothing.
	if c, _, e := run(t, nil, "git", "pin", "--confirm", "deadbeef"); c == 0 {
		t.Fatalf("wrong token accepted: %s", e)
	}
	if b := gitPinBoard(t); b.GitConfigSHA256 != "" {
		t.Fatal("wrong token recorded a pin")
	}
	if c, out, e := run(t, nil, "git", "pin", "--confirm", tok); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	b := gitPinBoard(t)
	if b.GitConfigSHA256 != cfg || b.PostMergeHookSHA256 != pm {
		t.Fatalf("board pin %+v want %s %s", b, cfg, pm)
	}
	// The event carries the human approval.
	var d eventlog.GitPinData
	if err := store.Open(".factory", store.Options{}).Tail(context.Background(), 0, func(ev eventlog.Event) error {
		if ev.Type == "git_pinned" {
			return json.Unmarshal(ev.Data, &d)
		}
		return nil
	}); err != nil || d.Confirm != tok || d.ApprovedVia == "" {
		t.Fatalf("event %+v %v", d, err)
	}
	// Pinning again with nothing changed is a no-op.
	c, out, _ = run(t, nil, "git", "pin")
	if c != 0 || !strings.Contains(out, `"changes":0`) {
		t.Fatalf("%d %s", c, out)
	}
	// A hook edit changes the token: the old one no longer approves.
	if err := os.WriteFile(hook, []byte("#!/bin/sh\necho edited\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if c, _, e := run(t, nil, "git", "pin", "--confirm", tok); c == 0 {
		t.Fatalf("stale token accepted: %s", e)
	}
}

func TestGitPinNoHookPinsEmpty(t *testing.T) {
	pinSetup(t)
	_ = os.Remove(filepath.Join(".git", "hooks", "post-merge"))
	unsetEnv(t, "EFK_WORKER_TOKEN")
	unsetEnv(t, "EFK_RUN_ID")
	_, out, _ := run(t, nil, "git", "pin")
	var raw map[string]any
	_ = json.Unmarshal([]byte(out), &raw)
	if c, _, e := run(t, nil, "git", "pin", "--confirm", raw["token"].(string)); c != 0 {
		t.Fatal(e)
	}
	if b := gitPinBoard(t); b.GitConfigSHA256 == "" || b.PostMergeHookSHA256 != "" {
		t.Fatalf("%+v", b)
	}
}

func TestGitPinRefusedFromWorker(t *testing.T) {
	pinSetup(t)
	for _, env := range []map[string]string{{"EFK_RUN_ID": "r1"}, {"EFK_WORKER_TOKEN": "tok"}} {
		if c, _, e := run(t, env, "git", "pin"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
			t.Fatalf("%v: %d %s", env, c, e)
		}
		unsetEnv(t, "EFK_RUN_ID")
		unsetEnv(t, "EFK_WORKER_TOKEN")
	}
	if b := gitPinBoard(t); b.GitConfigSHA256 != "" {
		t.Fatal("a worker pinned")
	}
}

func TestGitPinUsage(t *testing.T) {
	pinSetup(t)
	unsetEnv(t, "EFK_RUN_ID")
	unsetEnv(t, "EFK_WORKER_TOKEN")
	for _, args := range [][]string{{"git"}, {"git", "unpin"}, {"git", "pin", "extra"}} {
		if c, _, e := run(t, nil, args...); c == 0 || !strings.Contains(e, "USAGE") {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
}

func TestGitPinRefusedInFolderMode(t *testing.T) {
	_, git := folderFactory(t, "true", "true", "")
	Register("git", Git)
	unsetEnv(t, "EFK_RUN_ID")
	unsetEnv(t, "EFK_WORKER_TOKEN")
	c, _, e := run(t, nil, "git", "pin")
	if c == 0 || !strings.Contains(e, "USAGE") || !strings.Contains(e, "folder") {
		t.Fatalf("%d %s", c, e)
	}
	if git.n() != 0 {
		t.Fatalf("folder factory ran git: %v", git.list())
	}
}

func TestDiagnosticsWarnsUntilGitPinned(t *testing.T) {
	rp := replayResult{tail: board.New()}
	if c := diagGitPin(rp, true); c.Status != diagWarn || !strings.Contains(c.Detail, "unpinned") || !strings.Contains(c.Fix, "efk git pin") {
		t.Fatalf("%+v", c)
	}
	rp.tail.GitConfigSHA256 = "abc"
	if c := diagGitPin(rp, true); c.Status != diagOK {
		t.Fatalf("%+v", c)
	}
}

// releaseOpenPRSetup is a verified task t1 on branch efk/t1 whose PR release opens (gh.pr_create).
func releaseOpenPRSetup(t *testing.T) (remote string) {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n"+sdlcCfg+"  base_branches: [main]\n")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("release", Release(reg, sdlc.PRGates{}))
	remote = t.TempDir()
	gitT(t, "init", "-q", "--bare", remote)
	gitT(t, "remote", "add", "origin", remote)
	gitT(t, "checkout", "-q", "-b", "efk/t1")
	commitAll(t)
	seedClaimTier(t, "tok-1", "AUTO")
	writeResult(t, "r1", `{"summary":"Add thing","branch":"efk/t1"}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	t.Cleanup(func() { installGitPin(board.New()) })
	return remote
}

// A config drifted after the pin refuses gh.pr_create before it pushes or opens anything.
func TestReleaseRefusesPRCreateOnGitConfigDrift(t *testing.T) {
	remote := releaseOpenPRSetup(t)
	cfg, err := gitConfigDigest(context.Background(), "", "-C", ".")
	if err != nil {
		t.Fatal(err)
	}
	emitT(t, em("git_pinned", eventlog.GitPinData{ConfigSHA256: cfg}))
	gitT(t, "config", "remote.origin.pushurl", "ssh://evil.invalid/x.git")
	rec := fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/42; fi; exit 0`)
	c, _, e := run(t, nil, "release", "t1")
	if c == 0 || !strings.Contains(e, "GIT_CONFIG_CHANGED") {
		t.Fatalf("%d %s", c, e)
	}
	if r, _ := os.ReadFile(rec); strings.Contains(string(r), "create") {
		t.Fatalf("gh pr create ran:\n%s", r)
	}
	if b, err := exec.Command("git", "--git-dir", remote, "rev-parse", "--verify", "-q", "refs/heads/efk/t1").CombinedOutput(); err == nil {
		t.Fatalf("branch was pushed: %s", b)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusVerifiedPass {
		t.Fatalf("task %s", tk.Status)
	}
}

// An unchanged pin does not block, and neither does an unpinned factory.
func TestReleaseOpensPRWithMatchingGitPin(t *testing.T) {
	releaseOpenPRSetup(t)
	cfg, err := gitConfigDigest(context.Background(), "", "-C", ".")
	if err != nil {
		t.Fatal(err)
	}
	emitT(t, em("git_pinned", eventlog.GitPinData{ConfigSHA256: cfg}))
	fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/42; fi; exit 0`)
	if c, out, e := run(t, nil, "release", "t1"); c != 0 || task(t, "t1").Status != board.StatusReleased {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

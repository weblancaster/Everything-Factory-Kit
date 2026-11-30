//go:build unix

package cli

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// gitEnvTargets are the daemon tests TestTestsIgnoreInheritedGitEnv starts, one child process each.
// Both end in git commands that go wrong under an inherited GIT_DIR. The sweep test ticks a daemon
// that adds the worktree .worktrees/c1 on branch efk/c1; it passes under a leak into a repository
// without an origin remote (it adds one), so it only has to start: a daemon run it dispatches
// outlives the test and can fail its temp-dir cleanup on a busy host, which is not this test's
// business. The plan-to-release test cannot pass without committing and pushing efk/p.a, so its
// PASS shows the child ran git.
var gitEnvTargets = []struct {
	name string
	pass bool
}{
	{"TestDaemonSweepSkipsBusyThenExpires", false},
	{"TestDaemonOnceDrivesPlanToRelease", true},
}

// victimGit runs git in dir for the victim repository this file builds and reads. It drops every
// inherited GIT_* variable and ignores the user's and system's git config, and gives git a fixed
// identity, so the victim is the same wherever the test runs, whatever GIT_DIR or commit.gpgsign
// the caller exported.
func victimGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	c := exec.Command(gitPath(t), args...)
	c.Dir = dir
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "GIT_") {
			c.Env = append(c.Env, kv)
		}
	}
	c.Env = append(c.Env, "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
	b, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, b)
	}
	return strings.TrimSpace(string(b))
}

// victimState is what a stray git command changes in a repository: its refs (every branch,
// efk/<task> ones included), HEAD, local config (a remote), registered worktrees and index. Every
// command only reads: git status would refresh the index.
func victimState(t *testing.T, repo string) string {
	t.Helper()
	var sb strings.Builder
	for _, args := range [][]string{
		{"for-each-ref", "--format=%(objectname) %(refname)"},
		{"rev-parse", "--symbolic-full-name", "HEAD"},
		{"config", "--local", "--list"},
		{"worktree", "list", "--porcelain"},
		{"ls-files", "--stage"},
	} {
		fmt.Fprintf(&sb, "$ git %s\n%s\n", strings.Join(args, " "), victimGit(t, repo, args...))
	}
	return sb.String()
}

// changedLines lists the lines only after has ("+ ...") and then those only before has ("- ...").
func changedLines(before, after string) []string {
	b, a := strings.Split(before, "\n"), strings.Split(after, "\n")
	var out []string
	for _, l := range a {
		if l != "" && !slices.Contains(b, l) {
			out = append(out, "+ "+l)
		}
	}
	for _, l := range b {
		if l != "" && !slices.Contains(a, l) {
			out = append(out, "- "+l)
		}
	}
	return out
}

// A test binary started with GIT_DIR set (git exports it to hooks, and a shell can export it)
// must not let it reach the git commands its tests run: each `git init`, `git remote add`,
// `git commit` and `git worktree add` would act on the repository GIT_DIR names instead of the
// test's own temp repo. TestMain drops the variable. This starts each daemon test of
// gitEnvTargets in a child process that inherits GIT_DIR=<victim>/.git, a repository without an
// origin remote, and requires the victim to be as it was: no new worktree, no efk/* branch, no
// commit, no remote, no staged file.
func TestTestsIgnoreInheritedGitEnv(t *testing.T) {
	victim := t.TempDir()
	victimGit(t, victim, "init", "-q", "-b", "main")
	victimGit(t, victim, "commit", "-q", "--allow-empty", "-m", "v")
	before := victimState(t, victim)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range gitEnvTargets {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		c := exec.CommandContext(ctx, exe, "-test.run=^"+tc.name+"$", "-test.v", "-test.count=1", "-test.timeout=2m")
		// A directory git cannot find a repository from (GIT_CEILING_DIRECTORIES stops the search at
		// its parent), so a git command of the child reaches one only through GIT_DIR, even when a
		// daemon run the test left behind starts git after the test has returned.
		c.Dir = t.TempDir()
		c.Env = append(os.Environ(), "GIT_DIR="+filepath.Join(victim, ".git"), "GIT_CEILING_DIRECTORIES="+filepath.Dir(c.Dir))
		c.WaitDelay = 10 * time.Second // a process the child left behind must not hold this test up
		out, runErr := c.CombinedOutput()
		cancel()
		if after := victimState(t, victim); after != before {
			t.Fatalf("GIT_DIR=%s reached the git commands of %s, and the victim repository changed (+ gained, - lost):\n%s\nchild output:\n%s",
				filepath.Join(victim, ".git"), tc.name, strings.Join(changedLines(before, after), "\n"), out)
		}
		if !bytes.Contains(out, []byte("=== RUN   "+tc.name+"\n")) || bytes.Contains(out, []byte("--- SKIP: "+tc.name+" ")) {
			t.Fatalf("%s did not run in the child (renamed or skipped?), so this test proves nothing:\n%s", tc.name, out)
		}
		if tc.pass && !bytes.Contains(out, []byte("--- PASS: "+tc.name+" ")) {
			t.Fatalf("%s did not pass in the child (%v):\n%s", tc.name, runErr, out)
		}
	}
}

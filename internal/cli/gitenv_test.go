package cli

import (
	"os"
	"path/filepath"
	"testing"
)

// repoGitEnv names the variables that make git act on other files than those of the repository
// around its working directory: where the repository, its objects, index and working tree are.
// Git exports some of them to hooks (a commit in a linked worktree runs its hooks with an absolute
// GIT_DIR and GIT_INDEX_FILE), so a `go test` started from a hook, or from a shell that has them,
// hands them to every git command the tests run. The commits, remotes, worktrees and efk/<task>
// branches of the tests then land in that repository instead of in the test's own temp repo. The
// first seven are entries of git's own list of repository-local variables (`git rev-parse
// --local-env-vars`; GIT_PREFIX is the directory git started in, relative to the working tree);
// GIT_NAMESPACE puts every ref a command reads or writes under another namespace. The rest of that
// list (GIT_CONFIG*, grafts, replace refs, the shallow file) is left alone on purpose: those
// variables configure git or change what it reads, and a caller may export such variables, like
// GIT_CONFIG_GLOBAL and GIT_CEILING_DIRECTORIES, to isolate the run.
var repoGitEnv = []string{
	"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE",
}

// unsetRepoGitEnv drops repoGitEnv from this process, and so from every process its tests start.
// TestMain calls it before any test runs. A package whose tests run git has to keep the variables
// out the same way: internal/packs/sdlc has this TestMain, internal/discover builds the
// environment of its git without them (gitIn).
func unsetRepoGitEnv() {
	for _, k := range repoGitEnv {
		_ = os.Unsetenv(k)
	}
}

// TestUnsetRepoGitEnvDropsEveryRepoLocatingVariable pins the names above, one by one, and that
// the variables that only configure git are left alone.
func TestUnsetRepoGitEnvDropsEveryRepoLocatingVariable(t *testing.T) {
	drop := []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE"}
	keep := []string{"GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CEILING_DIRECTORIES", "GIT_AUTHOR_NAME", "GIT_SSH_COMMAND"}
	// A path under a regular file: if a git command of a goroutine left over from an earlier test
	// meets it while it is set, the command fails and creates nothing, even as root.
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	bad := filepath.Join(file, "git")
	for _, k := range append(append([]string{}, drop...), keep...) {
		t.Setenv(k, bad)
	}
	unsetRepoGitEnv()
	for _, k := range drop {
		if v, ok := os.LookupEnv(k); ok {
			t.Errorf("%s=%q survives unsetRepoGitEnv", k, v)
		}
	}
	for _, k := range keep {
		if v, ok := os.LookupEnv(k); !ok || v != bad {
			t.Errorf("unsetRepoGitEnv changed %s: %q, %v", k, v, ok)
		}
	}
}

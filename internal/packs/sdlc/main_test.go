package sdlc

import (
	"os"
	"path/filepath"
	"testing"
)

// repoGitEnv names the variables that make git act on other files than those of the repository
// around its working directory (GIT_DIR, GIT_INDEX_FILE, ...). Git exports some of them to hooks,
// so a `go test` started from one hands them to every git command a test runs; internal/cli's
// gitenv_test.go says which variables are listed and why.
var repoGitEnv = []string{
	"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE",
}

func unsetRepoGitEnv() {
	for _, k := range repoGitEnv {
		_ = os.Unsetenv(k)
	}
}

// TestMain drops repoGitEnv before any test runs. TestPRCreatePushesWorkspaceBranch runs git init,
// commit, remote add and push in temp dirs; under an inherited GIT_DIR they would commit and add a
// remote in the repository GIT_DIR names.
func TestMain(m *testing.M) {
	unsetRepoGitEnv()
	os.Exit(m.Run())
}

// TestUnsetRepoGitEnvDropsEveryRepoLocatingVariable pins the names above, one by one, and that
// the variables that only configure git are left alone.
func TestUnsetRepoGitEnvDropsEveryRepoLocatingVariable(t *testing.T) {
	drop := []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE"}
	keep := []string{"GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CEILING_DIRECTORIES", "GIT_AUTHOR_NAME", "GIT_SSH_COMMAND"}
	for _, k := range append(append([]string{}, drop...), keep...) {
		t.Setenv(k, filepath.Join(t.TempDir(), k))
	}
	want := map[string]string{}
	for _, k := range keep {
		want[k] = os.Getenv(k)
	}
	unsetRepoGitEnv()
	for _, k := range drop {
		if v, ok := os.LookupEnv(k); ok {
			t.Errorf("%s=%q survives unsetRepoGitEnv", k, v)
		}
	}
	for k, w := range want {
		if v, ok := os.LookupEnv(k); !ok || v != w {
			t.Errorf("unsetRepoGitEnv changed %s: %q, %v", k, v, ok)
		}
	}
}

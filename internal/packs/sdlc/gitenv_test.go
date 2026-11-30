package sdlc

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// TestTestsIgnoreInheritedGitEnv starts TestPRCreatePushesWorkspaceBranch in a child process that
// inherits a GIT_DIR no git command can use (it lies under a regular file). If TestMain lets the
// variable through, the test's git commands fail on it; they create nothing there. A GIT_DIR that
// names a real repository would instead take the test's commit and remote.
func TestTestsIgnoreInheritedGitEnv(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	name := "TestPRCreatePushesWorkspaceBranch"
	c := exec.CommandContext(ctx, exe, "-test.run=^"+name+"$", "-test.v", "-test.count=1", "-test.timeout=1m")
	c.Dir = t.TempDir()
	c.Env = append(os.Environ(), "GIT_DIR="+filepath.Join(file, "git"))
	c.WaitDelay = 10 * time.Second
	out, err := c.CombinedOutput()
	if !bytes.Contains(out, []byte("=== RUN   "+name+"\n")) || bytes.Contains(out, []byte("--- SKIP: "+name+" ")) {
		t.Fatalf("%s did not run in the child (renamed or skipped?), so this test proves nothing:\n%s", name, out)
	}
	if err != nil || !bytes.Contains(out, []byte("--- PASS: "+name+" ")) {
		t.Fatalf("%s fails when the test binary inherits GIT_DIR (%v):\n%s", name, err, out)
	}
}

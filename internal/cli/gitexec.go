package cli

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os/exec"
	"slices"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// gitExec starts every git process internal/cli runs: gitseam_test.go fails on any other exec of
// "git" in this package. dir is the working directory ("" = this process's); stdout and stderr
// receive git's output, nil discards it, and one writer for both interleaves them as
// exec.Cmd.CombinedOutput does. Tests replace it to count or refuse git calls: a folder factory
// (mode: folder) never runs git.
//
// Every call runs with gitNeutralize in front: a worker shares the checkout's .git, so a hook it
// planted (post-checkout, reference-transaction, ...) or a core.fsmonitor command it configured
// must never run as the kernel's user. A network subcommand (fetch, ls-remote, push, pull, clone,
// remote) also runs gitPinGuard first: it refuses with GIT_CONFIG_CHANGED, before git starts, when
// the git config no longer matches the one a human pinned with `efk git pin`.
var gitExec = func(ctx context.Context, dir string, stdout, stderr io.Writer, args ...string) error {
	if err := gitPinGuard(ctx, dir, args); err != nil {
		return err
	}
	return runGit(ctx, dir, stdout, stderr, append(slices.Clone(gitNeutralize), args...))
}

// gitNeutralize turns off hooks and the fsmonitor command for one git process.
var gitNeutralize = []string{"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"}

func runGit(ctx context.Context, dir string, stdout, stderr io.Writer, args []string) error {
	c := exec.CommandContext(ctx, "git", args...)
	c.Dir, c.Stdout, c.Stderr = dir, stdout, stderr
	return c.Run()
}

// gitOutput is git's standard output with standard error discarded, like exec.Cmd.Output.
func gitOutput(ctx context.Context, dir string, args ...string) ([]byte, error) {
	var out bytes.Buffer
	err := gitExec(ctx, dir, &out, nil, args...)
	return out.Bytes(), err
}

// gitCombined is git's standard output and standard error interleaved, like
// exec.Cmd.CombinedOutput.
func gitCombined(ctx context.Context, dir string, args ...string) ([]byte, error) {
	var out bytes.Buffer
	err := gitExec(ctx, dir, &out, &out, args...)
	var ee *efkerr.Error
	if errors.As(err, &ee) { // refused before git ran (GIT_CONFIG_CHANGED): say why in the output
		out.WriteString(ee.Error())
	}
	return out.Bytes(), err
}

package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/cli"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// runMain marks a child process that is this test binary standing in for the efk binary:
// TestMain then runs main(), the verb registrations these tests pin, instead of the tests.
const runMain = "EFK_TEST_RUN_MAIN"

func TestMain(m *testing.M) {
	if os.Getenv(runMain) == "1" {
		main() // exits the process with the verb's exit code
		return
	}
	os.Exit(m.Run())
}

// efk runs main() with args in a child process started in dir, with a throwaway HOME and no EFK_*
// variables of the caller's, and returns its exit code, stdout and stderr.
func efk(t *testing.T, dir string, args ...string) (code int, stdout, stderr string) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, args...)
	cmd.Dir = dir
	cmd.Env = []string{runMain + "=1", "HOME=" + dir}
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "EFK_") && !strings.HasPrefix(kv, "HOME=") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	var exit *exec.ExitError
	if err := cmd.Run(); errors.As(err, &exit) {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return code, out.String(), errb.String()
}

// factory writes a factory under a new directory and returns that directory. It holds two tasks,
// each verified_pass with its merge proposed (the state efk release leaves a task in while its PR
// checks run): p.auto's merge needs no yes, p.human's carries a recorded one. No config is applied.
func factory(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	fdir := filepath.Join(dir, ".factory")
	params, err := eventlog.Blobs{Dir: filepath.Join(fdir, "blobs", "sha256")}.Put([]byte(`{"repo":"o/r","pr":7}`))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	s := store.Open(fdir, store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err = s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "main_test"}}, func(tx *store.Tx) error {
		for _, tk := range []struct {
			id       string
			needsYes bool
		}{{"p.auto", false}, {"p.human", true}} {
			ref := eventlog.TaskRef{TaskID: tk.id, RunID: "r-" + tk.id}
			for _, ev := range []struct {
				typ  string
				data any
			}{
				{"task_queued", eventlog.TaskRef{TaskID: tk.id, Role: "engineer"}},
				{"claimed", eventlog.RunData{TaskRef: ref}},
				{"submitted", eventlog.RunData{TaskRef: ref}},
				{"verified_pass", eventlog.RunData{TaskRef: ref}},
				{"effect_proposed", eventlog.EffectData{EffectID: "merge-" + tk.id + "-a1", Kind: cli.MergeKind, TaskRef: eventlog.TaskRef{TaskID: tk.id}, ParamsSHA256: params, NeedsYes: tk.needsYes}},
			} {
				if _, err := tx.Emit(ev.typ, ev.data); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

// main registers the wait verb with the same effect registry as pending, approve and release. With
// it, a merge that policy needs no yes for does not make wait fail WAIT_NEEDS_HUMAN: the task is
// still moving and the wait runs to its deadline. With none (cli.Wait(nil)), effect.NeedsYesNow
// fails closed and every proposed effect counts as waiting for a human. internal/cli tests build
// Wait themselves and never see main.go, so only this test fails when the registration changes.
func TestWaitIsRegisteredWithTheEffectRegistry(t *testing.T) {
	dir := factory(t)
	for _, tc := range []struct {
		id            string
		exit          int
		code, pending string
	}{
		{"p.auto", 124, "WAIT_TIMEOUT", `"pending":""`},
		{"p.human", 4, "WAIT_NEEDS_HUMAN", `"pending":"effect:merge-p.human-a1"`}, // a yes recorded at proposal: needs a human either way
	} {
		c, out, e := efk(t, dir, "wait", tc.id, "--until", "released", "--timeout", "200ms", "--interval", "1s", "--dir", filepath.Join(dir, ".factory"))
		if c != tc.exit || !strings.Contains(e, `"error_code":"`+tc.code+`"`) || !strings.Contains(out, tc.pending) {
			t.Errorf("%s: exit %d, want %d %s: %s %s", tc.id, c, tc.exit, tc.code, out, e)
		}
	}
}

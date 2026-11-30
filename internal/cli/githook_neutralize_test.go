package cli

import (
	"os"
	"path/filepath"
	"testing"
)

// plantHooks writes executable post-checkout and reference-transaction hooks into the shared
// .git/hooks and returns the marker files they create when they run.
func plantHooks(t *testing.T) (postCheckout, refTx string) {
	t.Helper()
	common := gitIn(t, ".", "rev-parse", "--git-common-dir")
	if !filepath.IsAbs(common) {
		abs, err := filepath.Abs(common)
		if err != nil {
			t.Fatal(err)
		}
		common = abs
	}
	if err := os.MkdirAll(filepath.Join(common, "hooks"), 0o755); err != nil {
		t.Fatal(err)
	}
	markers := t.TempDir()
	out := [2]string{}
	for i, name := range []string{"post-checkout", "reference-transaction"} {
		out[i] = filepath.Join(markers, name)
		// The fixture's fake worker commits in the plan worktree; that is the worker's own git, not the
		// kernel's, so the hook ignores a parent that is `git ... commit -qm work`.
		body := "#!/bin/sh\ncase \"$(ps -o args= -p $PPID)\" in *'commit -qm work'*) exit 0;; esac\necho ran \"$0\" \"$@\" >> '" + out[i] + "'\n"
		if err := os.WriteFile(filepath.Join(common, "hooks", name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return out[0], out[1]
}

func noMarker(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); err == nil {
		b, _ := os.ReadFile(path)
		t.Fatalf("planted hook ran: %s\n%s", path, b)
	}
}

// A control: the same hooks do run when git is started without the kernel's neutralization.
func TestPlantedHooksRunWithoutNeutralization(t *testing.T) {
	syncSetup(t)
	pc, _ := plantHooks(t)
	if err := runGit(t.Context(), "", nil, nil, []string{"worktree", "add", "-q", "--detach", filepath.Join(t.TempDir(), "w"), "HEAD"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(pc); err != nil {
		t.Fatalf("control: the planted post-checkout hook did not run: %v", err)
	}
}

func TestProduceNeutralizesPlantedHooks(t *testing.T) {
	e := syncSetup(t)
	gitT(t, "worktree", "remove", "--force", e.ws) // a fresh task: produce creates the worktree
	pc, rt := plantHooks(t)
	if err := e.produce(t); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(e.ws); err != nil {
		t.Fatalf("produce did not create the worktree: %v", err)
	}
	noMarker(t, pc)
	noMarker(t, rt)
}

func TestPlanNeutralizesPlantedHooks(t *testing.T) {
	e := syncSetup(t)
	pc, rt := plantHooks(t)
	tk := task(t, "r.a")
	_, _ = e.d.plan(&tk, false) // the planner run itself is not under test; the worktree add is
	noMarker(t, pc)
	noMarker(t, rt)
}

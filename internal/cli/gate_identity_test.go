package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// AC-W1-6: no task id, workspace or root means no identity variables at all, never empty or
// relative ones.
func TestGateIdentity(t *testing.T) {
	for _, in := range [][3]string{{"", "/w", "/r"}, {"p.s1", "", "/r"}, {"p.s1", "/w", ""}} {
		if got := gateIdentity(in[0], in[1], in[2]); got != nil {
			t.Fatalf("gateIdentity(%q): %q, want nil", in, got)
		}
	}
	got := gateIdentity("p.s1", "/w/x", "/r")
	want := []string{"EFK_TASK_ID=p.s1", "EFK_WORKSPACE=/w/x", "EFK_ROOT=/r"}
	if len(got) != 3 || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("%q, want %q", got, want)
	}
	cwd, _ := os.Getwd()
	if got := gateIdentity("p.s1", "w", "."); len(got) != 3 || got[1] != "EFK_WORKSPACE="+filepath.Join(cwd, "w") || got[2] != "EFK_ROOT="+cwd {
		t.Fatalf("relative paths: %q", got)
	}
}

// identityGate appends "EFK_TASK_ID|EFK_WORKSPACE|EFK_ROOT" (unset = <unset>) to file.
func identityGate(file string) string {
	return `echo "${EFK_TASK_ID-<unset>}|${EFK_WORKSPACE-<unset>}|${EFK_ROOT-<unset>}" >> ` + file
}

func readLines(t *testing.T, file string) []string {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
}

// AC-W1-1, AC-W1-2: verify gives the gate the task id, its workspace and the repo root. The
// identity is in the cache key: t1 re-verified on the same tree is answered from its own cached
// pass, t2 on that tree runs the gate again. gates.fingerprint never sees the identity.
func TestVerifyGateIdentityKeysCache(t *testing.T) {
	tmp := t.TempDir()
	ids, fps, ok := filepath.Join(tmp, "ids"), filepath.Join(tmp, "fps"), filepath.Join(tmp, "ok")
	workSetup(t, "gates:\n  cache: \"on\"\n  fingerprint: 'echo ${EFK_TASK_ID-none} >> "+fps+"; echo tc1'\n  commands:\n"+
		"    a: '"+identityGate(ids)+"'\n    b: 'test -f "+ok+"'\n")
	root, _ := os.Getwd()
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedFail {
		t.Fatalf("%d %s %s", c, out, e)
	}
	_ = os.WriteFile(ok, nil, 0o644)
	if c, _, e := run(t, nil, "requeue", "t1"); c != 0 {
		t.Fatal(e)
	}
	seedReclaim(t, "tok-2")
	submitted(t, "tok-2", "r2")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if d := lastData(t, "verified_pass"); d.TaskID != "t1" || d.GateCached["a"] != "r1" || len(d.GateCached) != 1 {
		t.Fatalf("t1 re-verify not answered from its own cache: %+v", d)
	}
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "t2", Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t2", RunID: "r3"}, WorkerTokenSHA256: worker.TokenSHA("tok-3")}))
	submitted(t, "tok-3", "r3")
	if c, out, e := run(t, nil, "verify", "t2"); c != 0 || task(t, "t2").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if d := lastData(t, "verified_pass"); d.TaskID != "t2" || len(d.GateCached) != 0 {
		t.Fatalf("t2 answered from another task's cache: %+v", d)
	}
	if got, want := readLines(t, ids), []string{"t1|" + root + "|" + root, "t2|" + root + "|" + root}; strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("gate saw %q, want %q", got, want)
	}
	if got := readLines(t, fps); strings.Join(got, ",") != "none,none,none" {
		t.Fatalf("fingerprint saw %q", got)
	}
}

// AC-W1-3: the --base-dir baseline run gets the same EFK_TASK_ID and EFK_WORKSPACE = the base
// checkout; the task run gets its own workspace.
func TestVerifyBaselineGateIdentity(t *testing.T) {
	ids := filepath.Join(t.TempDir(), "ids")
	base := t.TempDir()
	workSetup(t, "gates:\n  commands:\n    test: '"+identityGate(ids)+"'\n")
	root, _ := os.Getwd()
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, out, e := run(t, nil, "verify", "t1", "--base-dir", base); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
	want := []string{"t1|" + base + "|" + root, "t1|" + root + "|" + root}
	if got := readLines(t, ids); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("gate saw %q, want %q", got, want)
	}
}

// AC-W1-4: a folder factory's gate gets the task id, the run folder and the factory's folder.
func TestFolderVerifyGateIdentity(t *testing.T) {
	ids := filepath.Join(t.TempDir(), "ids")
	folderFactory(t, folderWorker, "test -s out.txt && "+identityGate(ids), "")
	root, _ := os.Getwd()
	id := addWorkflowTask(t, "w", "scan")
	daemonOnce(t) // produce
	daemonOnce(t) // verify
	tk := task(t, id)
	if tk.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v", tk)
	}
	if got, want := readLines(t, ids), []string{id + "|" + tk.Workspace + "|" + root}; strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("gate saw %q, want %q", got, want)
	}
}

// AC-W1-5: an improve shadow run's gates get the shadow task id, the throwaway worktree and the
// repo toplevel.
func TestShadowGateIdentity(t *testing.T) {
	ids := filepath.Join(t.TempDir(), "ids")
	improveSetup(t, "    ids: '"+identityGate(ids)+"'\n")
	top := gitT(t, "rev-parse", "--show-toplevel")
	_, _, _ = run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"be terse"}`))
	if c, out, e := run(t, nil, "improve", "run"); c != 0 {
		t.Fatal(out, e)
	}
	lines := readLines(t, ids)
	if len(lines) != 6 {
		t.Fatalf("want 6 shadow gate runs (3 tasks x 2 sides), got %q", lines)
	}
	for _, l := range lines {
		f := strings.Split(l, "|")
		side, ok := strings.CutPrefix(f[0], "shadow-")
		if !ok || len(f) != 3 || (side != "A" && side != "B") || !filepath.IsAbs(f[1]) || filepath.Base(f[1]) != side || f[2] != top {
			t.Fatalf("shadow gate saw %q", l)
		}
	}
}

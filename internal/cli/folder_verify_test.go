package cli

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// With sandbox.mask_credentials on, a folder factory's worker and gates run through the mask
// prefix like a code factory's.
func TestFolderRunsMasked(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("credential masking is Linux-only")
	}
	marker := filepath.Join(t.TempDir(), "runs")
	_, git := folderFactory(t, folderWorker+" && echo worker=${EFK_TEST_MASKED:-0} >> "+marker,
		"test -s out.txt && echo gate=${EFK_TEST_MASKED:-0} >> "+marker, maskOn)
	log := fakeBwrap(t, false)
	id := addWorkflowTask(t, "w", "scan")
	daemonOnce(t) // produce
	daemonOnce(t) // verify
	if tk := task(t, id); tk.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v", tk)
	}
	if b, _ := os.ReadFile(marker); string(b) != "worker=1\ngate=1\n" {
		t.Fatalf("runs: %q (bwrap %q)", b, bwrapCalls(log))
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// AC-7 (file present): folder verify runs the gate in the run folder and records verified_pass
// with the run folder's output hash as the verified sha; no git runs.
func TestFolderVerifyPass(t *testing.T) {
	_, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	id := addWorkflowTask(t, "w", "scan")
	daemonOnce(t) // produce
	if c, out, e := run(t, nil, "verify", id, "--base-dir", "."); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatal(c, out, e)
	}
	daemonOnce(t) // verify
	tk := task(t, id)
	h, err := outputHash(tk.Workspace)
	if err != nil || tk.Status != board.StatusVerifiedPass || tk.VerifiedSHA != h || len(h) != 64 {
		t.Fatalf("%+v %s %v", tk, h, err)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// AC-7 (file absent): the gate fails, verified_fail; the retry runs in the same run folder, is
// told it may hold the previous attempt's files, and passes.
func TestFolderVerifyFailRetriesInSameFolder(t *testing.T) {
	worker := `if [ -f tried ]; then echo done > out.txt; fi; touch tried; echo '{"summary":"s"}' > {run_dir}/result.json`
	_, git := folderFactory(t, worker, "test -s out.txt", "")
	id := addWorkflowTask(t, "w", "scan")
	daemonOnce(t) // produce
	daemonOnce(t) // verify
	first := task(t, id)
	if first.Status != board.StatusVerifiedFail || first.LastError != "GATE_FAILED" {
		t.Fatalf("%+v", first)
	}
	for i := 0; i < 4 && task(t, id).Status != board.StatusVerifiedPass; i++ {
		daemonOnce(t) // requeue, produce, verify
	}
	tk := task(t, id)
	if tk.Status != board.StatusVerifiedPass || tk.Workspace != first.Workspace || tk.Attempt != 2 {
		t.Fatalf("%+v (first %s)", tk, first.Workspace)
	}
	if entries, _ := os.ReadDir(filepath.Dir(tk.Workspace)); len(entries) != 1 {
		t.Fatalf("retry made another run folder: %v", entries)
	}
	capsule, _ := os.ReadFile(filepath.Join(".factory", "runs", tk.RunID, "capsule.md"))
	if !strings.Contains(string(capsule), "may hold files from a previous attempt") {
		t.Fatalf("%s", capsule)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// AC-7 (file edited during the gates): OUTPUT_CHANGED, no verdict; the task stays submitted.
func TestFolderVerifyOutputChanged(t *testing.T) {
	_, git := folderFactory(t, folderWorker, "test -s out.txt && echo again >> out.txt", "")
	id := addWorkflowTask(t, "w", "scan")
	daemonOnce(t) // produce
	c, out, e := run(t, nil, "verify", id)
	if c == 0 || !strings.Contains(e, `"error_code":"OUTPUT_CHANGED"`) {
		t.Fatal(c, out, e)
	}
	if tk := task(t, id); tk.Status != board.StatusSubmitted || tk.VerifiedSHA != "" {
		t.Fatalf("%+v", tk)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

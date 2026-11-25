package cli

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// AC-6: end to end in an empty folder with no git: interview fixture → `efk init --mode folder` →
// `efk plan add` → daemon ticks (produce, verify) → the human approves the held output. Then
// outputs/scan/latest/out.txt is the approved output, the task is released, and gitExec was
// called 0 times.
func TestFolderE2EApproveOutput(t *testing.T) {
	root, tk, git := folderRunToHeld(t)
	o := "output:" + tk.TaskID
	c, out, e := run(t, humanCLI, "approve", o, "--confirm", token(t, o))
	if c != 0 {
		t.Fatal(c, out, e)
	}
	if res := jsonMap(t, out); res["status"] != board.StatusReleased || res["latest"] != "outputs/scan/latest" {
		t.Fatalf("%v", res)
	}
	if b, err := os.ReadFile(filepath.Join(root, "outputs", "scan", "latest", "out.txt")); err != nil || string(b) != "done\n" {
		t.Fatalf("latest/out.txt: %q %v", b, err)
	}
	daemonOnce(t)
	if got := task(t, tk.TaskID); got.Status != board.StatusReleased {
		t.Fatalf("%+v", got)
	}
	if exists(filepath.Join(root, ".git")) || exists(filepath.Join(root, ".gitignore")) {
		t.Fatal("git files appeared")
	}
	if n := git.n(); n != 0 {
		t.Fatalf("%d git calls: %v", n, git.list())
	}
}

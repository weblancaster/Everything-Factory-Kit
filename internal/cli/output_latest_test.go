package cli

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// approveOut approves held output id as the human at a terminal and returns the JSON result.
func approveOut(t *testing.T, id string) map[string]any {
	t.Helper()
	o := "output:" + id
	c, out, e := run(t, humanCLI, "approve", o, "--confirm", token(t, o))
	if c != 0 {
		t.Fatalf("approve %s: %d %s %s", o, c, out, e)
	}
	return jsonMap(t, out)
}

// showLatest is `efk task show`'s latest field for task id.
func showLatest(t *testing.T, id string) any {
	t.Helper()
	c, out, e := run(t, nil, "task", "show", id)
	if c != 0 {
		t.Fatal(e)
	}
	return jsonMap(t, out)["latest"]
}

// noTemp fails when a temporary latest entry was left in the workflow folder.
func noTemp(t *testing.T, wf string) {
	t.Helper()
	entries, _ := os.ReadDir(filepath.Join("outputs", wf))
	for _, en := range entries {
		if strings.HasPrefix(en.Name(), ".latest") {
			t.Fatalf("left behind: %s", en.Name())
		}
	}
}

// sameFile reports whether paths a and b name the same existing file or folder.
func sameFile(a, b string) bool {
	fa, err := os.Stat(a)
	if err != nil {
		return false
	}
	fb, err := os.Stat(b)
	return err == nil && os.SameFile(fa, fb)
}

// AC-4: two outputs of one workflow approved in order: both run folders stay, and
// outputs/<workflow>/latest is a relative link to the second; task show says which is latest.
func TestLatestFollowsApprovals(t *testing.T) {
	reg, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	a := heldTask(t, "a", "scan")
	b := heldTask(t, "b", "scan")
	latest := filepath.Join("outputs", "scan", "latest")
	if res := approveOut(t, a.TaskID); res["latest_form"] != "link" {
		t.Fatalf("%v", res)
	}
	if l, err := os.Readlink(latest); err != nil || l != filepath.Base(a.Workspace) {
		t.Fatalf("after a: %q %v", l, err)
	}
	approveOut(t, b.TaskID)
	if l, err := os.Readlink(latest); err != nil || l != filepath.Base(b.Workspace) {
		t.Fatalf("after b: %q %v", l, err)
	}
	for _, ws := range []string{a.Workspace, b.Workspace} {
		if got, err := os.ReadFile(filepath.Join(ws, "out.txt")); err != nil || string(got) != "done\n" {
			t.Fatalf("%s: %q %v", ws, got, err)
		}
	}
	if real, err := filepath.EvalSymlinks(latest); err != nil || !sameFile(real, b.Workspace) {
		t.Fatalf("latest resolves to %q %v", real, err)
	}
	if showLatest(t, a.TaskID) != false || showLatest(t, b.TaskID) != true {
		t.Fatal("task show latest")
	}
	noTemp(t, "scan")
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// Where no link can be made, latest is a regular file holding the run folder name; the next
// approval rewrites it, task show reads it, and once links work again a link replaces the file.
func TestLatestFileWhereNoLinks(t *testing.T) {
	reg, _ := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	a := heldTask(t, "a", "scan")
	b := heldTask(t, "b", "scan")
	c := heldTask(t, "c", "scan")
	old := symlinkAt
	symlinkAt = func(*os.Root, string, string) error {
		return &os.LinkError{Op: "symlink", Err: syscall.EPERM}
	}
	t.Cleanup(func() { symlinkAt = old })
	latest := filepath.Join("outputs", "scan", "latest")
	for _, tk := range []board.Task{a, b} {
		if res := approveOut(t, tk.TaskID); res["latest_form"] != "file" {
			t.Fatalf("%v", res)
		}
		fi, err := os.Lstat(latest)
		got, _ := os.ReadFile(latest)
		if err != nil || !fi.Mode().IsRegular() || string(got) != filepath.Base(tk.Workspace)+"\n" {
			t.Fatalf("%v %v %q", fi, err, got)
		}
		if showLatest(t, tk.TaskID) != true {
			t.Fatalf("%s is not latest", tk.TaskID)
		}
	}
	if showLatest(t, a.TaskID) != false {
		t.Fatal("a is still latest")
	}
	symlinkAt = old
	if res := approveOut(t, c.TaskID); res["latest_form"] != "link" {
		t.Fatalf("%v", res)
	}
	if l, err := os.Readlink(latest); err != nil || l != filepath.Base(c.Workspace) || showLatest(t, c.TaskID) != true || showLatest(t, b.TaskID) != false {
		t.Fatalf("%q %v", l, err)
	}
	noTemp(t, "scan")
}

// A latest that is a folder of the human's is never replaced: the approval is recorded (the task
// is released) and the command fails LATEST_NOT_UPDATED, leaving the folder and no temp entry.
func TestLatestNeverReplacesAFolder(t *testing.T) {
	reg, _ := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	tk := heldTask(t, "w", "scan")
	mine := filepath.Join("outputs", "scan", "latest", "mine.txt")
	if err := os.MkdirAll(filepath.Dir(mine), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(mine, []byte("keep\n"), 0o644)
	o := "output:" + tk.TaskID
	c, _, e := run(t, humanCLI, "approve", o, "--confirm", token(t, o))
	if c == 0 || !strings.Contains(e, `"error_code":"LATEST_NOT_UPDATED"`) || !strings.Contains(e, "released") {
		t.Fatalf("%d %s", c, e)
	}
	if task(t, tk.TaskID).Status != board.StatusReleased {
		t.Fatalf("%+v", task(t, tk.TaskID))
	}
	if got, err := os.ReadFile(mine); err != nil || string(got) != "keep\n" {
		t.Fatalf("%q %v", got, err)
	}
	if showLatest(t, tk.TaskID) != false {
		t.Fatal("a folder counted as latest")
	}
	noTemp(t, "scan")
}

// readLatest never follows the link and opens nothing but a regular file: a FIFO named latest is
// no answer (and no hang), a link's target is read as text.
func TestReadLatestOnlyLinksAndFiles(t *testing.T) {
	root := t.TempDir()
	wf := filepath.Join(root, "outputs", "w")
	_ = os.MkdirAll(wf, 0o755)
	p := filepath.Join(wf, "latest")
	if err := syscall.Mkfifo(p, 0o644); err != nil {
		t.Skip(err)
	}
	if name, form := readLatest(root, "w"); name != "" || form != "" {
		t.Fatalf("fifo: %q %q", name, form)
	}
	_ = os.Remove(p)
	_ = os.Symlink("/etc", p)
	if name, form := readLatest(root, "w"); name != "/etc" || form != "link" {
		t.Fatalf("link: %q %q", name, form)
	}
	_ = os.Remove(p)
	_ = os.WriteFile(p, []byte(" 20261125T150405Z-p.s1 \nmore\n"), 0o644)
	if name, form := readLatest(root, "w"); name != "20261125T150405Z-p.s1" || form != "file" {
		t.Fatalf("file: %q %q", name, form)
	}
	if name, _ := readLatest(root, "missing"); name != "" {
		t.Fatal(name)
	}
}

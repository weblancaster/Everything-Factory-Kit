package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

var folderStamp = time.Date(2026, 11, 25, 15, 4, 5, 0, time.FixedZone("PST", -8*3600))

// AC-10: a run folder is outputs/<workflow>/<UTC stamp>-<task>/, dashes in the workflow id kept;
// a task of no workflow goes to outputs/misc/; a retry reuses the folder of the last claim.
func TestRunFolder(t *testing.T) {
	root := t.TempDir()
	tk := &board.Task{TaskID: "wf-morning-scan-p1.s1", Workflow: "morning-scan"}
	ws, reused, err := runFolder(root, tk, folderStamp)
	want := filepath.Join(root, "outputs", "morning-scan", "20261125T230405Z-wf-morning-scan-p1.s1")
	if err != nil || reused || ws != want || !isRunFolder(root, tk, ws) {
		t.Fatalf("%s %v %v", ws, reused, err)
	}
	tk.Workspace = ws
	if again, reused, err := runFolder(root, tk, folderStamp.Add(time.Hour)); err != nil || !reused || again != ws {
		t.Fatalf("retry: %s %v %v", again, reused, err)
	}
	// A workspace that is not this task's run folder is never reused: a new folder is made.
	tk.Workspace = filepath.Join(root, "elsewhere")
	if ws2, reused, err := runFolder(root, tk, folderStamp.Add(time.Hour)); err != nil || reused || ws2 == ws || !strings.HasPrefix(filepath.Base(ws2), "20261126T000405Z-") {
		t.Fatalf("%s %v %v", ws2, reused, err)
	}
	// The same second twice is refused, never shared.
	tk.Workspace = ""
	if _, _, err := runFolder(root, tk, folderStamp); err == nil {
		t.Fatal("existing run folder taken over")
	}
	misc := &board.Task{TaskID: "p.a"}
	if ws, _, err := runFolder(root, misc, folderStamp); err != nil || filepath.Dir(ws) != filepath.Join(root, "outputs", "misc") {
		t.Fatalf("%s %v", ws, err)
	}
	// A workflow id that is no plain id is filed under misc, never used as a path.
	odd := &board.Task{TaskID: "p.b", Workflow: "../x"}
	if ws, _, err := runFolder(root, odd, folderStamp); err != nil || filepath.Dir(ws) != filepath.Join(root, "outputs", "misc") {
		t.Fatalf("%s %v", ws, err)
	}
	_, _, err = runFolder(root, &board.Task{TaskID: "../escape"}, folderStamp)
	wantCode(t, err, "RUN_FOLDER_INVALID")
}

// outputs/ or the workflow folder as a link (or a file) is refused, and a linked run folder is no
// run folder.
func TestRunFolderRefusesLinks(t *testing.T) {
	root, elsewhere := t.TempDir(), t.TempDir()
	if err := os.Symlink(elsewhere, filepath.Join(root, "outputs")); err != nil {
		t.Skip(err)
	}
	_, _, err := runFolder(root, &board.Task{TaskID: "p.a"}, folderStamp)
	wantCode(t, err, "RUN_FOLDER_INVALID")
	if entries, _ := os.ReadDir(elsewhere); len(entries) != 0 {
		t.Fatalf("wrote through the link: %v", entries)
	}
	root2 := t.TempDir()
	tk := &board.Task{TaskID: "p.a"}
	ws, _, err := runFolder(root2, tk, folderStamp)
	if err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root2, "outputs", "misc", "20261125T230406Z-p.a")
	if err := os.Symlink(ws, link); err != nil {
		t.Fatal(err)
	}
	if isRunFolder(root2, tk, link) || isRunFolder(root2, &board.Task{TaskID: "p.b"}, ws) || isRunFolder(root2, &board.Task{TaskID: "p.a", Workflow: "scan"}, ws) {
		t.Fatal("not a run folder of the task, but accepted")
	}
	if !isRunFolder(root2, tk, ws) {
		t.Fatal("run folder refused")
	}
}

// A workflow folder swapped for a link out of the factory folder after runFolder checked it (a
// racing process) still gets no run folder made through the link.
func TestRunFolderRaceCannotEscape(t *testing.T) {
	root, elsewhere := t.TempDir(), t.TempDir()
	wf := filepath.Join(root, "outputs", "scan")
	afterRunFolderCheck = func() {
		if err := os.Remove(wf); err != nil {
			t.Error(err)
		}
		if err := os.Symlink(elsewhere, wf); err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(func() { afterRunFolderCheck = nil })
	_, _, err := runFolder(root, &board.Task{TaskID: "p.a", Workflow: "scan"}, folderStamp)
	wantCode(t, err, "RUN_FOLDER_INVALID")
	if entries, _ := os.ReadDir(elsewhere); len(entries) != 0 {
		t.Fatalf("made a run folder through the link: %v", entries)
	}
}

// Teardown takes a factory's mode from its applied config, else from efk.yaml; an efk.yaml that
// cannot tell (missing or not YAML) keeps today's code path.
func TestTeardownFolderMode(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".factory")
	if teardownFolder(dir) {
		t.Fatal("no factory: want the code path")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for body, want := range map[string]bool{
		"version: 2\n":                false,
		"version: 2\nmode: code\n":    false,
		"version: 2\nmode: folder\n":  true,
		"version: 2\nmode: [folder\n": false,
		"x":                           false,
	} {
		if err := os.WriteFile(filepath.Join(dir, "efk.yaml"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := teardownFolder(dir); got != want {
			t.Errorf("%q: folder=%v, want %v", body, got, want)
		}
	}
}

// The output hash covers names, contents, links and folders, and nothing else (not mtimes).
func TestOutputHash(t *testing.T) {
	dir := t.TempDir()
	write := func(p, s string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, p)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, p), []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	hash := func() string {
		t.Helper()
		h, err := outputHash(dir)
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	empty := hash()
	write("out.txt", "x\n")
	write("sub/a.csv", "a,b\n")
	h1 := hash()
	if h1 == empty || hash() != h1 {
		t.Fatal("hash not stable")
	}
	now := time.Now().Add(time.Hour)
	_ = os.Chtimes(filepath.Join(dir, "out.txt"), now, now)
	if hash() != h1 {
		t.Fatal("mtime changed the hash")
	}
	seen := map[string]bool{h1: true}
	for name, change := range map[string]func(){
		"edit":   func() { write("out.txt", "y\n") },
		"add":    func() { write("new.txt", "") },
		"mkdir":  func() { _ = os.Mkdir(filepath.Join(dir, "empty"), 0o755) },
		"link":   func() { _ = os.Symlink("out.txt", filepath.Join(dir, "l")) },
		"rename": func() { _ = os.Rename(filepath.Join(dir, "sub", "a.csv"), filepath.Join(dir, "sub", "b.csv")) },
	} {
		change()
		h := hash()
		if seen[h] {
			t.Fatalf("%s did not change the hash", name)
		}
		seen[h] = true
	}
	if _, err := outputHash(filepath.Join(dir, "out.txt")); err == nil {
		t.Fatal("hashed a file as a folder")
	}
}

// The planner guard sees the human's files change, and ignores outputs/, .factory/ and .git.
func TestFolderFingerprint(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{".factory/runs", "outputs/scan", ".git", "inputs"} {
		_ = os.MkdirAll(filepath.Join(root, d), 0o755)
	}
	_ = os.WriteFile(filepath.Join(root, "inputs", "watchlist.csv"), []byte("AAPL\n"), 0o644)
	fp := func() string {
		t.Helper()
		h, err := folderFingerprint(root, filepath.Join(root, ".factory"))
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	before := fp()
	for _, p := range []string{".factory/runs/x", "outputs/scan/out.txt", ".git/index"} {
		_ = os.WriteFile(filepath.Join(root, p), []byte("x"), 0o644)
	}
	if fp() != before {
		t.Fatal("outputs/, .factory/ or .git changed the fingerprint")
	}
	_ = os.WriteFile(filepath.Join(root, "inputs", "watchlist.csv"), []byte("AAPL\nMSFT\n"), 0o644)
	if fp() == before {
		t.Fatal("an edited input did not change the fingerprint")
	}
	before = fp()
	_ = os.WriteFile(filepath.Join(root, "notes.md"), nil, 0o644)
	if fp() == before {
		t.Fatal("a new file did not change the fingerprint")
	}
}

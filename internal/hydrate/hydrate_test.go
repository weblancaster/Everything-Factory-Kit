package hydrate

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func write(t *testing.T, p, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func opts(t *testing.T, entries ...string) (Options, string, string) {
	t.Helper()
	src, dst := t.TempDir(), t.TempDir()
	return Options{Src: src, Dst: dst, Entries: entries, IsIgnored: func(string) (bool, error) { return true, nil }}, src, dst
}

func wantCode(t *testing.T, err error, code string) {
	t.Helper()
	var e *efkerr.Error
	if !errors.As(err, &e) || e.Code != code {
		t.Fatalf("want %s, got %v", code, err)
	}
}

func empty(t *testing.T, dir string) {
	t.Helper()
	if ents, _ := os.ReadDir(dir); len(ents) != 0 {
		t.Fatalf("%s is not empty: %v", dir, ents)
	}
}

func TestCopyIsPrivate(t *testing.T) {
	o, src, dst := opts(t, "cache", "local.txt")
	write(t, filepath.Join(src, "cache/a/b.bin"), "bin")
	write(t, filepath.Join(src, "local.txt"), "local")
	st, err := Hydrate(o)
	if err != nil {
		t.Fatal(err)
	}
	if st.Entries != 4 { // cache, cache/a, cache/a/b.bin, local.txt
		t.Fatalf("entries %d", st.Entries)
	}
	got, _ := os.ReadFile(filepath.Join(dst, "cache/a/b.bin"))
	if string(got) != "bin" {
		t.Fatalf("copy %q", got)
	}
	// A write in the worktree never reaches the primary checkout, and the files are not links.
	write(t, filepath.Join(dst, "cache/a/b.bin"), "changed")
	if b, _ := os.ReadFile(filepath.Join(src, "cache/a/b.bin")); string(b) != "bin" {
		t.Fatalf("primary changed: %q", b)
	}
	si, _ := os.Stat(filepath.Join(src, "local.txt"))
	di, _ := os.Stat(filepath.Join(dst, "local.txt"))
	if os.SameFile(si, di) {
		t.Fatal("copy shares an inode with the primary file")
	}
	if fi, _ := os.Lstat(filepath.Join(dst, "cache")); fi.Mode()&fs.ModeSymlink != 0 || !fi.IsDir() {
		t.Fatal("cache is not a private directory")
	}
}

func TestRootsRefused(t *testing.T) {
	for _, e := range []string{".factory", ".factory/x", ".worktrees/t", "a/.git/config", "../x", "."} {
		o, _, dst := opts(t, e)
		_, err := Hydrate(o)
		wantCode(t, err, CodeFailed)
		empty(t, dst)
	}
	o, _, _ := opts(t, "missing")
	_, err := Hydrate(o)
	wantCode(t, err, CodeFailed)
	if !strings.Contains(err.Error(), "does not exist") {
		t.Fatal(err)
	}
	o, src, dst := opts(t, "tracked.txt")
	write(t, filepath.Join(src, "tracked.txt"), "x")
	o.IsIgnored = func(string) (bool, error) { return false, nil }
	_, err = Hydrate(o)
	wantCode(t, err, CodeFailed)
	if !strings.Contains(err.Error(), "not gitignored") {
		t.Fatal(err)
	}
	empty(t, dst)
	o.IsIgnored = func(string) (bool, error) { return false, errors.New("boom") }
	_, err = Hydrate(o)
	wantCode(t, err, CodeFailed)
}

func TestSecretRefusal(t *testing.T) {
	names := []string{".env", ".env.local", "k.pem", "a.KEY", ".npmrc", "id_rsa", "id_rsa.pub", "id_ed25519", "c.p12", "c.pfx", ".netrc", ".pypirc", ".git-credentials"}
	for _, n := range names {
		o, src, dst := opts(t, "config")
		write(t, filepath.Join(src, "config/ok.txt"), "ok")
		write(t, filepath.Join(src, "config/deep", n), "s")
		_, err := Hydrate(o)
		wantCode(t, err, CodeSecrets)
		empty(t, dst) // validated before any write
	}
	// Not secrets.
	for _, n := range []string{"env", "environment.txt", "key.txt", "monkey", "pem"} {
		o, src, _ := opts(t, "config")
		write(t, filepath.Join(src, "config", n), "x")
		if _, err := Hydrate(o); err != nil {
			t.Fatalf("%s: %v", n, err)
		}
	}
}

func TestSecretAllowlist(t *testing.T) {
	for _, tc := range []struct {
		allow []string
		ok    bool
	}{
		{[]string{"config/.env"}, true},        // exact path
		{[]string{"config"}, true},             // directory prefix
		{[]string{"config/"}, true},            // trailing slash cleaned
		{[]string{"conf"}, false},              // not a segment prefix
		{[]string{"config/other"}, false},      // sibling
		{[]string{"config/.env/extra"}, false}, // longer than the file
		{[]string{"other/config/.env"}, false}, // different root
		{nil, false},
	} {
		o, src, _ := opts(t, "config")
		write(t, filepath.Join(src, "config/.env"), "s")
		o.AllowSecret = tc.allow
		_, err := Hydrate(o)
		if tc.ok && err != nil || !tc.ok && err == nil {
			t.Fatalf("allow %v: err %v", tc.allow, err)
		}
		if !tc.ok {
			wantCode(t, err, CodeSecrets)
		}
	}
	// A root that is itself a secret file.
	o, src, _ := opts(t, ".env")
	write(t, filepath.Join(src, ".env"), "s")
	_, err := Hydrate(o)
	wantCode(t, err, CodeSecrets)
	o.AllowSecret = []string{".env"}
	if _, err := Hydrate(o); err != nil {
		t.Fatal(err)
	}
}

func TestSymlinks(t *testing.T) {
	o, src, dst := opts(t, "tree")
	write(t, filepath.Join(src, "tree/real/f.txt"), "f")
	if err := os.Symlink("real/f.txt", filepath.Join(src, "tree/inside")); err != nil {
		t.Fatal(err)
	}
	if _, err := Hydrate(o); err != nil {
		t.Fatal(err)
	}
	tgt, err := os.Readlink(filepath.Join(dst, "tree/inside"))
	if err != nil || tgt != "real/f.txt" {
		t.Fatalf("link %q %v", tgt, err)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "tree/inside")); string(b) != "f" {
		t.Fatalf("through the link: %q", b)
	}

	outside := t.TempDir()
	write(t, filepath.Join(outside, "x"), "x")
	for name, mk := range map[string]func(src string) error{
		"escaping":  func(s string) error { return os.Symlink("../../outside-target", filepath.Join(s, "tree/l")) },
		"absolute":  func(s string) error { return os.Symlink(filepath.Join(outside, "x"), filepath.Join(s, "tree/l")) },
		"dangling":  func(s string) error { return os.Symlink("nope", filepath.Join(s, "tree/l")) },
		"to itself": func(s string) error { return os.Symlink(".", filepath.Join(s, "tree/l")) }, // resolves to the root, not strictly inside
		"to root":   func(s string) error { return os.Symlink("../tree", filepath.Join(s, "tree/l")) },
	} {
		o, src, dst := opts(t, "tree")
		write(t, filepath.Join(src, "tree/a"), "a")
		write(t, filepath.Join(filepath.Dir(src), "outside-target"), "o")
		if err := mk(src); err != nil {
			t.Fatal(err)
		}
		_, err := Hydrate(o)
		if name == "to root" || name == "to itself" {
			wantCode(t, err, CodeFailed)
		} else {
			wantCode(t, err, CodeFailed)
		}
		empty(t, dst)
	}
}

func TestSymlinkedRootRefused(t *testing.T) {
	o, src, dst := opts(t, "link", "dir/inner")
	real := t.TempDir()
	write(t, filepath.Join(real, "f"), "f")
	if err := os.Symlink(real, filepath.Join(src, "link")); err != nil {
		t.Fatal(err)
	}
	_, err := Hydrate(o)
	wantCode(t, err, CodeFailed)
	empty(t, dst)
	// A symlinked parent component is refused too.
	o, src, dst = opts(t, "dir/inner")
	if err := os.Symlink(real, filepath.Join(src, "dir")); err != nil {
		t.Fatal(err)
	}
	_, err = Hydrate(o)
	wantCode(t, err, CodeFailed)
	empty(t, dst)
}

func TestBudgets(t *testing.T) {
	failClone := func(string, string, fs.FileMode) error { return errors.New("no reflink") }
	o, src, _ := opts(t, "d")
	write(t, filepath.Join(src, "d/a"), "123456")
	write(t, filepath.Join(src, "d/b"), "123456")
	o.Clone, o.MaxBytes = failClone, 10
	st, err := Hydrate(o)
	wantCode(t, err, CodeFailed) // the fallback copies count: 6+6 > 10
	if st.CopiedByte != 6 || st.Copied != 1 {
		t.Fatalf("stats %+v", st)
	}
	// Exactly at the budget passes.
	o, src, _ = opts(t, "d")
	write(t, filepath.Join(src, "d/a"), "12345")
	write(t, filepath.Join(src, "d/b"), "12345")
	o.Clone, o.MaxBytes = failClone, 10
	if st, err = Hydrate(o); err != nil || st.CopiedByte != 10 || st.Copied != 2 || st.Cloned != 0 {
		t.Fatalf("stats %+v err %v", st, err)
	}
	// Reflinks do not consume the byte budget.
	o, src, dst := opts(t, "d")
	write(t, filepath.Join(src, "d/a"), "123456789012")
	o.MaxBytes = 4
	o.Clone = func(s, d string, m fs.FileMode) error {
		b, _ := os.ReadFile(s)
		return os.WriteFile(d, b, m)
	}
	if st, err = Hydrate(o); err != nil || st.CopiedByte != 0 || st.Cloned != 1 {
		t.Fatalf("stats %+v err %v", st, err)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "d/a")); string(b) != "123456789012" {
		t.Fatal("clone content")
	}
	// A clone that fails halfway leaves nothing: the fallback still counts.
	o, src, _ = opts(t, "d")
	write(t, filepath.Join(src, "d/a"), "123456789012")
	o.MaxBytes = 4
	o.Clone = func(s, d string, m fs.FileMode) error {
		_ = os.WriteFile(d, []byte("x"), m)
		return errors.New("EOPNOTSUPP")
	}
	_, err = Hydrate(o)
	wantCode(t, err, CodeFailed)

	// Entry budget: directories, files and links each count.
	o, src, dst = opts(t, "d")
	for _, n := range []string{"a", "b", "c"} {
		write(t, filepath.Join(src, "d", n), n)
	}
	o.MaxEntries = 3 // d + 3 files = 4
	_, err = Hydrate(o)
	wantCode(t, err, CodeFailed)
	empty(t, dst)
	o.MaxEntries = 4
	if st, err = Hydrate(o); err != nil || st.Entries != 4 {
		t.Fatalf("stats %+v err %v", st, err)
	}
}

func TestDefaultCloneOrFallback(t *testing.T) {
	o, src, dst := opts(t, "d")
	write(t, filepath.Join(src, "d/a"), "payload")
	st, err := Hydrate(o)
	if err != nil || st.Cloned+st.Copied != 1 {
		t.Fatalf("%+v %v", st, err)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "d/a")); string(b) != "payload" {
		t.Fatal("content")
	}
	if fi, _ := os.Stat(filepath.Join(dst, "d/a")); fi.Mode().Perm() != 0o644 {
		t.Fatalf("mode %v", fi.Mode())
	}
}

func TestExistingDestinationNotOverwritten(t *testing.T) {
	o, src, dst := opts(t, "f")
	write(t, filepath.Join(src, "f"), "new")
	write(t, filepath.Join(dst, "f"), "old")
	_, err := Hydrate(o)
	wantCode(t, err, CodeFailed)
	if b, _ := os.ReadFile(filepath.Join(dst, "f")); string(b) != "old" {
		t.Fatal("overwritten")
	}
}

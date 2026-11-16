package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstallSelf(t *testing.T) {
	to := filepath.Join(t.TempDir(), "bin")
	Register("install-self", InstallSelf)
	c, out, e := run(t, map[string]string{"PATH": to}, "install-self", "--to", to)
	if c != 0 || !strings.Contains(out, `"on_path":true`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if st, err := os.Stat(filepath.Join(to, "efk")); err != nil || st.Mode().Perm() != 0o755 || st.Size() == 0 {
		t.Fatal(st, err)
	}
}

// Replacing an older install (e.g. the TypeScript-era symlink) is reported, not silent.
func TestInstallSelfReportsReplaced(t *testing.T) {
	to := filepath.Join(t.TempDir(), "bin")
	_ = os.MkdirAll(to, 0o755)
	if err := os.Symlink("/old/dist/cli.js", filepath.Join(to, "efk")); err != nil {
		t.Fatal(err)
	}
	Register("install-self", InstallSelf)
	c, out, e := run(t, map[string]string{"PATH": to}, "install-self", "--to", to)
	if c != 0 || !strings.Contains(out, `"replaced":"symlink to /old/dist/cli.js"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if st, _ := os.Lstat(filepath.Join(to, "efk")); st.Mode()&os.ModeSymlink != 0 {
		t.Fatal("still a symlink")
	}
}

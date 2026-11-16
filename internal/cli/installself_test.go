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

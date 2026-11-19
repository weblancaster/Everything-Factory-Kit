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
	c, out, e := run(t, map[string]string{"PATH": to, "HOME": t.TempDir(), "HERMES_HOME": ""}, "install-self", "--to", to, "--skills", "none")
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
	c, out, e := run(t, map[string]string{"PATH": to, "HOME": t.TempDir(), "HERMES_HOME": ""}, "install-self", "--to", to, "--skills", "none")
	if c != 0 || !strings.Contains(out, `"replaced":"symlink to /old/dist/cli.js"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if st, _ := os.Lstat(filepath.Join(to, "efk")); st.Mode()&os.ModeSymlink != 0 {
		t.Fatal("still a symlink")
	}
}

func TestInstallSelfInstallsSkillForDetectedHarness(t *testing.T) {
	home := t.TempDir()
	to := filepath.Join(home, "bin")
	Register("install-self", InstallSelf)
	c, out, e := run(t, map[string]string{"PATH": to, "HOME": home, "HERMES_HOME": filepath.Join(home, ".hermes")}, "install-self", "--to", to)
	if c != 0 || !strings.Contains(out, `"harness":"hermes"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if _, err := os.Stat(filepath.Join(home, ".hermes", "skills", "efk", "SKILL.md")); err != nil {
		t.Fatal(err)
	}
}

func TestInstallSelfSkillsNone(t *testing.T) {
	home := t.TempDir()
	to := filepath.Join(home, "bin")
	Register("install-self", InstallSelf)
	c, out, e := run(t, map[string]string{"PATH": to, "HOME": home, "HERMES_HOME": filepath.Join(home, ".hermes")}, "install-self", "--to", to, "--skills", "none")
	if c != 0 || strings.Contains(out, `"harness"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

// The desktop app passes --json; it must be accepted.
func TestInstallSelfAcceptsJSONFlag(t *testing.T) {
	home := t.TempDir()
	to := filepath.Join(home, "bin")
	Register("install-self", InstallSelf)
	c, out, e := run(t, map[string]string{"PATH": to, "HOME": home, "HERMES_HOME": ""}, "install-self", "--to", to, "--json", "--skills", "none")
	if c != 0 || !strings.Contains(out, `"installed"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

func TestUIInstallVerb(t *testing.T) {
	Register("ui", UI)
	ui := filepath.Join(t.TempDir(), "ui")
	env := map[string]string{"EFK_UI_DIR": ui, "HOME": t.TempDir()}
	if c, out, e := run(t, env, "ui", "install", filepath.Join(t.TempDir(), "missing.tar")); c == 0 {
		t.Fatal(c, out, e)
	}
	if c, _, e := run(t, env, "ui"); c != 2 || !strings.Contains(e, "USAGE") {
		t.Fatal(c, e)
	}
}

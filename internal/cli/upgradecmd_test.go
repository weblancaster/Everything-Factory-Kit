package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

func upgradeEnv(t *testing.T, formats map[string]string) (map[string]string, string) {
	t.Helper()
	home := t.TempDir()
	env := map[string]string{"HOME": home, "XDG_CONFIG_HOME": filepath.Join(home, "cfg"), "APPDATA": filepath.Join(home, "cfg"), "HERMES_HOME": "", "EFK_UI_DIR": filepath.Join(home, "ui")}
	for k, v := range env {
		t.Setenv(k, v)
	}
	for name, first := range formats {
		root := filepath.Join(home, name)
		if err := os.MkdirAll(filepath.Join(root, ".factory"), 0o755); err != nil {
			t.Fatal(err)
		}
		if first != "" {
			if err := os.WriteFile(filepath.Join(root, ".factory", "events.jsonl"), []byte(first+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := registry.Upsert(root); err != nil {
			t.Fatal(err)
		}
	}
	return env, home
}

func TestUpgradeCheckVerdicts(t *testing.T) {
	Register("upgrade", Upgrade)
	env, _ := upgradeEnv(t, map[string]string{"cur": `{"v":3}`, "old": `{"v":1}`, "empty": ""})
	c, out, e := run(t, env, "upgrade", "check", "--json")
	if c != 0 || !strings.Contains(out, `"verdict":"migrate"`) || !strings.Contains(out, `"verdict":"ok"`) || strings.Contains(out, "refuse") {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

func TestUpgradeCheckRefusesNewerAndInstallSelfAborts(t *testing.T) {
	Register("upgrade", Upgrade)
	Register("install-self", InstallSelf)
	env, home := upgradeEnv(t, map[string]string{"cur": `{"v":3}`, "new": `{"v":99}`})
	c, out, e := run(t, env, "upgrade", "check", "--json")
	if c == 0 || !strings.Contains(out, `"verdict":"refuse"`) || !strings.Contains(out, "FORMAT_NEWER") || !strings.Contains(e, "UPGRADE_REFUSED") {
		t.Fatalf("%d %s %s", c, out, e)
	}
	to := filepath.Join(home, "bin")
	c, out, e = run(t, env, "install-self", "--to", to, "--skills", "none")
	if c == 0 || !strings.Contains(e, "UPGRADE_REFUSED") {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if _, err := os.Stat(filepath.Join(to, "efk")); err == nil {
		t.Fatal("binary installed despite refuse")
	}
}

package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// mkFactory creates root/.factory with a valid config and an event log whose first line has
// format version v (0 = no log).
func mkFactory(t *testing.T, name string, v int) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), name)
	dir := filepath.Join(root, ".factory")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "efk.yaml"), []byte(cfgV1), 0o644); err != nil {
		t.Fatal(err)
	}
	if v > 0 {
		line := `{"v":` + string(rune('0'+v)) + `,"seq":1}` + "\n"
		if err := os.WriteFile(filepath.Join(dir, "events.jsonl"), []byte(line), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func writeReg(t *testing.T, roots ...string) map[string]string {
	t.Helper()
	var rows []map[string]any
	for i, r := range roots {
		rows = append(rows, map[string]any{"id": "efk-" + string(rune('a'+i)), "name": filepath.Base(r), "root": r,
			"watch_port": 4747 + i, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z"})
	}
	b, _ := json.Marshal(map[string]any{"version": 1, "factories": rows})
	p := filepath.Join(t.TempDir(), "factories.json")
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return map[string]string{"EFK_FACTORIES": p, "HOME": t.TempDir()}
}

func runUpgrade(t *testing.T, env map[string]string) (int, upgradeReport, string) {
	t.Helper()
	Register("upgrade", Upgrade)
	c, out, e := run(t, env, "upgrade", "check", "--json")
	var r upgradeReport
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatalf("bad json %q: %v (stderr %q)", out, err, e)
	}
	return c, r, out
}

func verdicts(r upgradeReport) map[string]string {
	m := map[string]string{}
	for _, f := range r.Factories {
		m[f.ID] = f.Verdict
	}
	return m
}

func TestUpgradeCheckOK(t *testing.T) {
	env := writeReg(t, mkFactory(t, "a", 3), mkFactory(t, "b", 0))
	c, r, _ := runUpgrade(t, env)
	if c != 0 || r.Status != "ok" || r.RegistryError != nil || len(r.Factories) != 2 || r.Factories[0].Verdict != "ok" {
		t.Fatalf("%d %+v", c, r)
	}
}

func TestUpgradeCheckVerdicts(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "gone")
	noCfg := filepath.Join(t.TempDir(), "nocfg")
	_ = os.MkdirAll(filepath.Join(noCfg, ".factory"), 0o755)
	env := writeReg(t, mkFactory(t, "new", 4), mkFactory(t, "old", 2), missing, noCfg)
	c, r, _ := runUpgrade(t, env)
	v := verdicts(r)
	if c != 1 || r.Status != "fail" || v["efk-a"] != "refuse" || v["efk-b"] != "refuse" || v["efk-c"] != "missing" || v["efk-d"] != "error" {
		t.Fatalf("%d %+v", c, r)
	}
	if !strings.Contains(r.Factories[0].Detail, "FORMAT_NEWER") || !strings.Contains(r.Factories[1].Detail, "FORMAT_OLDER_UNSUPPORTED") {
		t.Fatalf("%+v", r.Factories)
	}
}

func TestUpgradeCheckMissingOnlyWarns(t *testing.T) {
	env := writeReg(t, mkFactory(t, "a", 3), filepath.Join(t.TempDir(), "gone"))
	c, r, _ := runUpgrade(t, env)
	if c != 0 || r.Status != "warn" {
		t.Fatalf("%d %+v", c, r)
	}
}

func TestUpgradeCheckCorruptLogIsError(t *testing.T) {
	root := mkFactory(t, "a", 3)
	_ = os.WriteFile(filepath.Join(root, ".factory", "events.jsonl"), []byte("not json\n"), 0o644)
	c, r, _ := runUpgrade(t, writeReg(t, root))
	if c != 1 || r.Factories[0].Verdict != "error" {
		t.Fatalf("%d %+v", c, r)
	}
}

func TestUpgradeCheckRegistryError(t *testing.T) {
	p := filepath.Join(t.TempDir(), "factories.json")
	_ = os.WriteFile(p, []byte("nope"), 0o644)
	c, r, out := runUpgrade(t, map[string]string{"EFK_FACTORIES": p, "HOME": t.TempDir()})
	if c != 1 || r.Status != "fail" || r.RegistryError == nil || r.RegistryError.Code != "REGISTRY_CORRUPT" || r.Factories == nil || len(r.Factories) != 0 {
		t.Fatalf("%d %s", c, out)
	}
	if !strings.Contains(out, `"factories":[]`) {
		t.Fatalf("factories must be [] not null: %s", out)
	}
}

func TestUpgradeCheckJSONShape(t *testing.T) {
	env := writeReg(t, mkFactory(t, "a", 3))
	_, _, out := runUpgrade(t, env)
	var raw map[string]json.RawMessage
	_ = json.Unmarshal([]byte(out), &raw)
	if len(raw) != 3 || string(raw["registry_error"]) != "null" {
		t.Fatalf("%s", out)
	}
	var fs []map[string]string
	_ = json.Unmarshal(raw["factories"], &fs)
	if len(fs[0]) != 4 {
		t.Fatalf("%s", out)
	}
}

func TestUpgradeUsage(t *testing.T) {
	Register("upgrade", Upgrade)
	if c, _, e := run(t, nil, "upgrade"); c != 2 || !strings.Contains(e, "USAGE") {
		t.Fatal(c, e)
	}
}

func TestInstallSelfAbortsOnRefuse(t *testing.T) {
	to := filepath.Join(t.TempDir(), "bin")
	env := writeReg(t, mkFactory(t, "new", 4))
	env["PATH"], env["HERMES_HOME"] = to, ""
	Register("install-self", InstallSelf)
	c, out, e := run(t, env, "install-self", "--to", to, "--skills", "none")
	if c == 0 || !strings.Contains(e, "UPGRADE_BLOCKED") || !strings.Contains(e, "FORMAT_NEWER") || out != "" {
		t.Fatalf("%d %q %q", c, out, e)
	}
	if _, err := os.Stat(filepath.Join(to, "efk")); err == nil {
		t.Fatal("binary was installed despite refuse")
	}
}

func TestInstallSelfAbortsOnError(t *testing.T) {
	to := filepath.Join(t.TempDir(), "bin")
	root := mkFactory(t, "bad", 3)
	_ = os.Remove(filepath.Join(root, ".factory", "efk.yaml"))
	env := writeReg(t, root)
	env["PATH"], env["HERMES_HOME"] = to, ""
	Register("install-self", InstallSelf)
	if c, _, e := run(t, env, "install-self", "--to", to, "--skills", "none"); c == 0 || !strings.Contains(e, "UPGRADE_BLOCKED") {
		t.Fatal(c, e)
	}
}

func TestInstallSelfWarnsOnMissing(t *testing.T) {
	to := filepath.Join(t.TempDir(), "bin")
	env := writeReg(t, filepath.Join(t.TempDir(), "gone"))
	env["PATH"], env["HERMES_HOME"] = to, ""
	Register("install-self", InstallSelf)
	c, out, e := run(t, env, "install-self", "--to", to, "--skills", "none")
	if c != 0 || !strings.Contains(out, `"warnings"`) || !strings.Contains(out, "missing") {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if _, err := os.Stat(filepath.Join(to, "efk")); err != nil {
		t.Fatal(err)
	}
}

package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

// TestMain points every cli test at a throwaway registry so no test can touch the user's
// ~/.config/efk/factories.json, and drops the git variables that name a repository (GIT_DIR, ...)
// so none of them can send the git commands of a test to another repository: see gitenv_test.go.
func TestMain(m *testing.M) {
	unsetRepoGitEnv()
	d, err := os.MkdirTemp("", "efk-cli-registry-")
	if err != nil {
		panic(err)
	}
	_ = os.Setenv("EFK_FACTORIES", filepath.Join(d, "factories.json"))
	c := m.Run()
	_ = os.RemoveAll(d)
	os.Exit(c)
}

func TestRegistryGuardKeepsTestsOffTheUserRegistry(t *testing.T) {
	home, _ := os.UserHomeDir()
	if strings.HasPrefix(registry.Path(), filepath.Join(home, ".config")) {
		t.Fatal("tests resolve the real registry:", registry.Path())
	}
}

// fixtureRegistry builds a registry with a valid running factory, a valid stopped one, a root
// without .factory (invalid) and a root that no longer exists (missing). Ids and timestamps are
// fixed so the output is a stable golden.
func fixtureRegistry(t *testing.T) (path string, roots [4]string) {
	t.Helper()
	base, _ := filepath.EvalSymlinks(t.TempDir())
	for i, n := range []string{"running", "stopped", "invalid", "missing"} {
		roots[i] = filepath.Join(base, n)
		if n != "missing" {
			_ = os.MkdirAll(roots[i], 0o755)
		}
		if n == "running" || n == "stopped" {
			_ = os.MkdirAll(filepath.Join(roots[i], ".factory", "locks"), 0o755)
		}
	}
	f := registry.File{Version: 1}
	for i, r := range roots {
		f.Factories = append(f.Factories, registry.Entry{ID: "efk-fixture" + string(rune('0'+i)), Name: filepath.Base(r), Root: r,
			WatchPort: 4747 + i, CreatedAt: "2026-11-12T23:15:25.881Z", UpdatedAt: "2026-11-17T23:50:58.426Z"})
	}
	b, _ := registry.Encode(f)
	path = filepath.Join(t.TempDir(), "factories.json")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EFK_FACTORIES", path)
	return path, roots
}

func TestFactoriesJSONShapeAndReadOnly(t *testing.T) {
	path, roots := fixtureRegistry(t)
	l, err := lock.Acquire(context.Background(), filepath.Join(roots[0], ".factory", "locks", "daemon.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Release() }()
	before, _ := os.Stat(path)
	beforeBody, _ := os.ReadFile(path)
	Register("factories", Factories)
	c, out, e := run(t, nil, "factories", "--json")
	if c != 0 {
		t.Fatalf("%d %s", c, e)
	}
	// Normalise the temp roots so the golden is stable, then compare with the shared fixture the
	// desktop's Rust test parses (desktop/src-tauri/tests/fixtures/factories.json).
	norm := strings.ReplaceAll(out, filepath.Dir(roots[0]), "/tmp/efk-fixture")
	norm = strings.ReplaceAll(norm, path, "/tmp/efk-fixture/factories.json")
	golden := filepath.Join("..", "..", "desktop", "src-tauri", "tests", "fixtures", "factories.json")
	if os.Getenv("EFK_UPDATE_GOLDEN") == "1" {
		_ = os.WriteFile(golden, []byte(norm), 0o644)
	}
	want, err := os.ReadFile(golden)
	if err != nil || string(want) != norm {
		t.Fatalf("golden mismatch (EFK_UPDATE_GOLDEN=1 to refresh)\nwant %s\ngot  %s", want, norm)
	}
	var got struct {
		FactoriesPath string           `json:"factories_path"`
		Factories     []map[string]any `json:"factories"`
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil || got.FactoriesPath != path || len(got.Factories) != 4 {
		t.Fatal(out, err)
	}
	type flags struct{ running, missing, valid bool }
	for i, w := range []flags{{true, false, true}, {false, false, true}, {false, false, false}, {false, true, false}} {
		r := got.Factories[i]
		if r["running"] != w.running || r["missing"] != w.missing || r["valid"] != w.valid {
			t.Fatalf("row %d: %v", i, r)
		}
	}
	after, _ := os.Stat(path)
	afterBody, _ := os.ReadFile(path)
	if !after.ModTime().Equal(before.ModTime()) || string(afterBody) != string(beforeBody) || !os.SameFile(before, after) {
		t.Fatal("factories --json rewrote the registry")
	}
	if _, err := os.Stat(path + ".lock"); !os.IsNotExist(err) {
		t.Fatal("factories --json took the registry lock")
	}
	if _, err := os.Stat(filepath.Join(roots[1], ".factory", "locks", "daemon.lock")); !os.IsNotExist(err) {
		t.Fatal("running probe created a daemon.lock")
	}
}

func TestFactoriesEmptyAndText(t *testing.T) {
	t.Setenv("EFK_FACTORIES", filepath.Join(t.TempDir(), "none", "factories.json"))
	Register("factories", Factories)
	if c, out, e := run(t, nil, "factories", "--json"); c != 0 || !strings.Contains(out, `"factories":[]`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if c, out, _ := run(t, nil, "factories"); c != 0 || out != "No registered factories.\n" {
		t.Fatal(out)
	}
}

func TestFactoriesSubcommands(t *testing.T) {
	_, roots := fixtureRegistry(t)
	t.Setenv("HOME", t.TempDir())
	Register("factories", Factories)
	c, out, e := run(t, nil, "factories", "reassign-port", "efk-fixture1")
	var r struct {
		OK        bool   `json:"ok"`
		ID        string `json:"id"`
		WatchPort int    `json:"watch_port"`
	}
	if c != 0 || json.Unmarshal([]byte(out), &r) != nil || !r.OK || r.ID != "efk-fixture1" || r.WatchPort == 4748 || r.WatchPort < 4747 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	for _, bad := range [][]string{{"reassign-port", "nope"}, {"forget", "nope"}} {
		if c, _, e := run(t, nil, append([]string{"factories"}, bad...)...); c == 0 || !strings.Contains(e, "FACTORY_UNKNOWN") {
			t.Fatal(bad, e)
		}
	}
	for _, bad := range [][]string{{"reassign-port"}, {"forget"}, {"bogus"}, {"forget", "a", "b"}} {
		if c, _, e := run(t, nil, append([]string{"factories"}, bad...)...); c != 2 || !strings.Contains(e, "USAGE") {
			t.Fatal(bad, e)
		}
	}
	// forget refuses while the factory still has a daemon service installed.
	sp, _ := serviceFor(filepath.Join(roots[0], ".factory"), roots[0])
	_ = os.MkdirAll(filepath.Dir(sp.File), 0o755)
	_ = os.WriteFile(sp.File, []byte("x"), 0o644)
	if c, _, e := run(t, nil, "factories", "forget", "efk-fixture0"); c == 0 || !strings.Contains(e, "DAEMON_INSTALLED") {
		t.Fatal(e)
	}
	if c, out, e := run(t, nil, "factories", "forget", "efk-fixture1"); c != 0 || strings.TrimSpace(out) != `{"ok":true}` {
		t.Fatal(out, e)
	}
	f, _ := registry.Read()
	if len(f.Factories) != 3 {
		t.Fatal(f)
	}
}

func TestDaemonInstallEfkBinRegistersFactory(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("EFK_FACTORIES", filepath.Join(t.TempDir(), "factories.json"))
	_ = os.MkdirAll(".factory", 0o755)
	_ = os.WriteFile(".factory/efk.yaml", []byte("roles: {}\n"), 0o644)
	old, oldOS := serviceRunner, serviceOS
	defer func() { serviceRunner, serviceOS = old, oldOS }()
	serviceOS = "darwin"
	fail := true
	serviceRunner = func(n string, a ...string) error {
		if fail && len(a) > 0 && a[0] == "load" {
			return os.ErrPermission
		}
		return nil
	}
	Register("daemon", Daemon(effect.NewRegistry()))
	bin := filepath.Join(t.TempDir(), "my efk")
	_ = os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755)
	// A failed service load leaves no registry entry behind.
	if c, _, e := run(t, nil, "daemon", "install", "--efk-bin", bin); c == 0 || !strings.Contains(e, "SERVICE_FAILED") {
		t.Fatal(e)
	}
	if f, _ := registry.Read(); len(f.Factories) != 0 {
		t.Fatal("ghost entry", f)
	}
	fail = false
	for _, bad := range []string{"relative/efk", filepath.Join(t.TempDir(), "absent")} {
		if c, _, e := run(t, nil, "daemon", "install", "--efk-bin", bad); c != 2 || !strings.Contains(e, "USAGE") {
			t.Fatal(bad, e)
		}
	}
	c, out, e := run(t, nil, "daemon", "install", "--efk-bin", bin)
	if c != 0 {
		t.Fatal(e)
	}
	var res struct{ Installed string }
	_ = json.Unmarshal([]byte(out), &res)
	body, _ := os.ReadFile(res.Installed)
	if !strings.Contains(string(body), "<string>"+bin+"</string>") {
		t.Fatal(string(body))
	}
	f, _ := registry.Read()
	wd, _ := os.Getwd()
	wd, _ = filepath.EvalSymlinks(wd)
	if len(f.Factories) != 1 || f.Factories[0].Root != wd || f.Factories[0].ID != registry.IDFor(wd) {
		t.Fatal(f)
	}
	// systemd: the binary path is quoted so a space does not split ExecStart.
	serviceOS = "linux"
	if c, out, e := run(t, nil, "daemon", "install", "--efk-bin", bin); c != 0 {
		t.Fatal(out, e)
	} else {
		_ = json.Unmarshal([]byte(out), &res)
		body, _ := os.ReadFile(res.Installed)
		if !strings.Contains(string(body), `ExecStart="`+bin+`" daemon`) {
			t.Fatal(string(body))
		}
	}
}

func TestDaemonStatusReportsRunningAndService(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("HOME", t.TempDir())
	_ = os.MkdirAll(".factory/locks", 0o755)
	Register("daemon", Daemon(effect.NewRegistry()))
	var st struct {
		Running   *bool `json:"running"`
		Installed *bool `json:"installed"`
		Service   *struct {
			Installed bool `json:"installed"`
		} `json:"service"`
	}
	c, out, e := run(t, nil, "daemon", "status")
	if c != 0 || json.Unmarshal([]byte(out), &st) != nil || st.Running == nil || *st.Running || st.Service == nil || st.Installed == nil {
		t.Fatal(out, e)
	}
	if _, err := os.Stat(".factory/locks/daemon.lock"); !os.IsNotExist(err) {
		t.Fatal("status created daemon.lock")
	}
	l, _ := lock.Acquire(context.Background(), ".factory/locks/daemon.lock")
	defer func() { _ = l.Release() }()
	_, out, _ = run(t, nil, "daemon", "status")
	if json.Unmarshal([]byte(out), &st) != nil || !*st.Running {
		t.Fatal(out)
	}
}

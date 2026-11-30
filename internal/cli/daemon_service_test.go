package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

// fakeServices swaps serviceRunner/serviceOS for the test; never touches the real service manager.
func fakeServices(t *testing.T, goos string) *[]string {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("EFK_FACTORIES", filepath.Join(t.TempDir(), "factories.json"))
	var calls []string
	old, oldOS := serviceRunner, serviceOS
	t.Cleanup(func() { serviceRunner, serviceOS = old, oldOS })
	serviceOS = goos
	serviceRunner = func(n string, a ...string) error { calls = append(calls, n+" "+strings.Join(a, " ")); return nil }
	Register("daemon", Daemon(effect.NewRegistry()))
	return &calls
}

func newRepo(t *testing.T, parent, name string) string {
	t.Helper()
	root := filepath.Join(parent, name)
	_ = os.MkdirAll(filepath.Join(root, ".factory"), 0o755)
	_ = os.WriteFile(filepath.Join(root, ".factory", "efk.yaml"), []byte("roles: {}\n"), 0o644)
	r, _ := filepath.EvalSymlinks(root)
	return r
}

func TestDaemonServiceDistinctPerFactory(t *testing.T) {
	for _, goos := range []string{"darwin", "linux"} {
		t.Run(goos, func(t *testing.T) {
			fakeServices(t, goos)
			a, b := newRepo(t, t.TempDir(), "api"), newRepo(t, t.TempDir(), "api")
			var labels []string
			for _, root := range []string{a, b} {
				c, out, e := run(t, nil, "daemon", "install", "--dir", filepath.Join(root, ".factory"))
				if c != 0 {
					t.Fatal(e)
				}
				var r struct{ Installed, Label string }
				_ = json.Unmarshal([]byte(out), &r)
				want := "dev.efk.daemon.api-" + strings.TrimPrefix(registry.IDFor(root), "efk-")
				if r.Label != want || filepath.Base(r.Installed) != want+map[string]string{"darwin": ".plist", "linux": ".service"}[goos] {
					t.Fatalf("got %s want %s", out, want)
				}
				labels = append(labels, r.Label)
			}
			sp, _ := serviceFor(filepath.Join(a, ".factory"), a)
			ents, _ := os.ReadDir(filepath.Dir(sp.File))
			if labels[0] == labels[1] || len(ents) != 2 {
				t.Fatal(labels, ents)
			}
		})
	}
}

func TestDaemonServiceLegacy(t *testing.T) {
	for _, goos := range []string{"darwin", "linux"} {
		t.Run(goos, func(t *testing.T) {
			calls := fakeServices(t, goos)
			root := newRepo(t, t.TempDir(), "api")
			other := newRepo(t, t.TempDir(), "api")
			dir := filepath.Join(root, ".factory")
			sp, _ := serviceFor(dir, root)
			ext := filepath.Ext(sp.File)
			svcDir := filepath.Dir(sp.File)
			_ = os.MkdirAll(svcDir, 0o755)
			bun := filepath.Join(svcDir, "io.everythingfactory."+registry.IDFor(root)+ext)
			slug := filepath.Join(svcDir, "dev.efk.daemon.api"+ext)
			_ = os.WriteFile(bun, []byte("x"), 0o644)
			_ = os.WriteFile(slug, []byte("daemon --dir "+dir+"\n"), 0o644)
			c, out, e := run(t, nil, "daemon", "status", "--dir", dir)
			if c != 0 || !strings.Contains(out, `"installed":false`) || !strings.Contains(out, bun) || !strings.Contains(out, slug) {
				t.Fatal(out, e)
			}
			// The other same-named repo does not claim this repo's slug-legacy service.
			if _, out, _ := run(t, nil, "daemon", "status", "--dir", filepath.Join(other, ".factory")); !strings.Contains(out, `"legacy":[]`) {
				t.Fatal(out)
			}
			c, out, e = run(t, nil, "daemon", "install", "--dir", dir)
			if c != 0 || !strings.Contains(out, "migrated") {
				t.Fatal(out, e)
			}
			for _, f := range []string{bun, slug} {
				if _, err := os.Stat(f); !os.IsNotExist(err) {
					t.Fatal("legacy left", f)
				}
			}
			stopped := strings.Join(*calls, "\n")
			want := map[string][]string{"darwin": {"launchctl unload " + bun, "launchctl unload " + slug},
				"linux": {"disable --now io.everythingfactory." + registry.IDFor(root) + ".service", "disable --now dev.efk.daemon.api.service"}}[goos]
			for _, w := range want {
				if !strings.Contains(stopped, w) {
					t.Fatal(w, stopped)
				}
			}
			if _, out, _ := run(t, nil, "daemon", "status", "--dir", dir); !strings.Contains(out, `"installed":true`) || !strings.Contains(out, `"legacy":[]`) {
				t.Fatal(out)
			}
			// uninstall also removes a legacy file that reappeared.
			_ = os.WriteFile(bun, []byte("x"), 0o644)
			if c, _, e := run(t, nil, "daemon", "uninstall", "--dir", dir); c != 0 {
				t.Fatal(e)
			}
			if ents, _ := os.ReadDir(svcDir); len(ents) != 0 {
				t.Fatal(ents)
			}
		})
	}
}

func TestTeardownStopsLegacyOnlyService(t *testing.T) {
	teardownRepo(t)
	withService(t, "darwin")
	_ = os.Remove(serviceFileForTest)
	root, _ := filepath.EvalSymlinks(repoRoot(".factory"))
	bun := filepath.Join(filepath.Dir(serviceFileForTest), "io.everythingfactory."+registry.IDFor(root)+".plist")
	mustWrite(t, bun, "<plist/>")
	as, err := planTeardown(".factory", "uninstall", false)
	if err != nil || len(as) == 0 || as[0].Op != "stop_service" || as[0].Path != bun {
		t.Fatal(as, err)
	}
	sp, _ := serviceFor(".factory", repoRoot(".factory"))
	if err := stopService(sp); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(bun); !os.IsNotExist(err) {
		t.Fatal("legacy left")
	}
}

func TestLegacyOwnsExactDir(t *testing.T) {
	d := t.TempDir()
	f := filepath.Join(d, "x.plist")
	_ = os.WriteFile(f, []byte("<string>--dir</string><string>"+d+"/a&amp;b-old/.factory</string>"), 0o644)
	if legacyOwns(f, d+"/a&b/.factory") || !legacyOwns(f, d+"/a&b-old/.factory") {
		t.Fatal("prefix or escape mismatch")
	}
	_ = os.WriteFile(f, []byte("ExecStart=\"/bin/efk\" daemon --dir "+d+"/api/.factory\n"), 0o644)
	if !legacyOwns(f, d+"/api/.factory") || legacyOwns(f, d+"/ap/.factory") {
		t.Fatal("systemd")
	}
}

func TestDaemonStatusInFlightAndTick(t *testing.T) {
	fakeServices(t, "darwin")
	root := newRepo(t, t.TempDir(), "api")
	dir := filepath.Join(root, ".factory")
	status := func() map[string]any {
		t.Helper()
		c, out, e := run(t, nil, "daemon", "status", "--dir", dir)
		if c != 0 {
			t.Fatal(e)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(out), &m); err != nil {
			t.Fatal(out)
		}
		return m
	}
	m := status()
	for _, k := range []string{"installed", "file", "label", "running", "service", "legacy", "in_flight"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("missing %s in %v", k, m)
		}
	}
	if m["in_flight"] != float64(0) {
		t.Fatalf("in_flight %v", m["in_flight"])
	}
	if _, ok := m["last_tick_at"]; ok { // stopped daemon, no tick file: omitted, never ""
		t.Fatalf("last_tick_at present without a tick: %v", m)
	}
	_ = os.MkdirAll(filepath.Join(dir, "locks"), 0o755) // the daemon creates it before its loop
	if err := touchDaemonTick(dir, 45*time.Second); err != nil {
		t.Fatal(err)
	}
	m = status()
	at, err := time.Parse(time.RFC3339, m["last_tick_at"].(string))
	if err != nil || time.Since(at) > time.Minute {
		t.Fatalf("last_tick_at %v", m["last_tick_at"])
	}
	if m["interval_sec"] != float64(45) {
		t.Fatalf("interval_sec %v", m["interval_sec"])
	}
}

func TestClaimedTaskCount(t *testing.T) {
	b := board.Board{Tasks: map[string]*board.Task{
		"a": {Status: board.StatusClaimed}, "b": {Status: board.StatusClaimed},
		"c": {Status: board.StatusQueued}, "d": {Status: board.StatusSubmitted},
	}}
	if n := claimedTasks(b); n != 2 {
		t.Fatal(n)
	}
}

func writeLimits(t *testing.T, root, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, ".factory", "efk.yaml"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func installedUnit(t *testing.T, root string) string {
	t.Helper()
	sp, err := serviceFor(filepath.Join(root, ".factory"), root)
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(sp.File)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestDaemonInstallRendersLimits(t *testing.T) {
	fakeServices(t, "linux")
	root := newRepo(t, t.TempDir(), "api")
	if c, _, e := run(t, nil, "daemon", "install", "--dir", filepath.Join(root, ".factory")); c != 0 {
		t.Fatal(e)
	}
	if u := installedUnit(t, root); strings.Contains(u, "MemoryMax=") || strings.Contains(u, "TasksMax=") {
		t.Fatalf("unset limits rendered:\n%s", u)
	}
	writeLimits(t, root, "limits: {daemon_memory_max: 2G, daemon_tasks_max: 512}\n")
	if c, _, e := run(t, nil, "daemon", "install", "--dir", filepath.Join(root, ".factory")); c != 0 {
		t.Fatal(e)
	}
	u := installedUnit(t, root)
	if !strings.Contains(u, "\nMemoryMax=2147483648\n") || !strings.Contains(u, "\nTasksMax=512\n") ||
		strings.Index(u, "TasksMax=") > strings.Index(u, "[Install]") {
		t.Fatalf("unit:\n%s", u)
	}
	writeLimits(t, root, "limits: {daemon_tasks_max: 64}\n")
	if c, _, e := run(t, nil, "daemon", "install", "--dir", filepath.Join(root, ".factory")); c != 0 {
		t.Fatal(e)
	}
	if u := installedUnit(t, root); strings.Contains(u, "MemoryMax=") || !strings.Contains(u, "\nTasksMax=64\n") {
		t.Fatalf("unit:\n%s", u)
	}
}

func TestDaemonInstallRefusesInvalidLimitsStatusTolerates(t *testing.T) {
	fakeServices(t, "linux")
	root := newRepo(t, t.TempDir(), "api")
	dir := filepath.Join(root, ".factory")
	writeLimits(t, root, "limits: {daemon_memory_max: 128M}\n")
	c, _, e := run(t, nil, "daemon", "install", "--dir", dir)
	if c == 0 || !strings.Contains(e, "CONFIG_INVALID") {
		t.Fatalf("install code %d: %s", c, e)
	}
	if c, out, e := run(t, nil, "daemon", "status", "--dir", dir); c != 0 {
		t.Fatalf("status: %s %s", out, e)
	}
	if c, _, e := run(t, nil, "daemon", "uninstall", "--dir", dir); c != 0 {
		t.Fatal(e)
	}
}

func TestDaemonLaunchdPlistIgnoresLimits(t *testing.T) {
	fakeServices(t, "darwin")
	root := newRepo(t, t.TempDir(), "api")
	writeLimits(t, root, "limits: {daemon_memory_max: 2G, daemon_tasks_max: 512}\n")
	if c, _, e := run(t, nil, "daemon", "install", "--dir", filepath.Join(root, ".factory")); c != 0 {
		t.Fatal(e)
	}
	if u := installedUnit(t, root); strings.Contains(u, "MemoryMax") || strings.Contains(u, "TasksMax") {
		t.Fatalf("plist:\n%s", u)
	}
}

func TestRestartDaemonPreservesLimits(t *testing.T) {
	fakeServices(t, "linux")
	root := newRepo(t, t.TempDir(), "api")
	writeLimits(t, root, "limits: {daemon_memory_max: 1G, daemon_tasks_max: 100}\n")
	if c, _, e := run(t, nil, "daemon", "install", "--dir", filepath.Join(root, ".factory")); c != 0 {
		t.Fatal(e)
	}
	bin := filepath.Join(t.TempDir(), "efk")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	out, err := restartDaemon(registry.Entry{ID: registry.IDFor(root), Root: root}, bin)
	if err != nil || out != "restarted" {
		t.Fatalf("restart: %q %v", out, err)
	}
	u := installedUnit(t, root)
	if !strings.Contains(u, "\nMemoryMax=1073741824\n") || !strings.Contains(u, "\nTasksMax=100\n") || !strings.Contains(u, bin) {
		t.Fatalf("unit after restart:\n%s", u)
	}
	// A limit changed in efk.yaml is picked up by the restart.
	writeLimits(t, root, "limits: {daemon_memory_max: 512M}\n")
	if out, err := restartDaemon(registry.Entry{ID: registry.IDFor(root), Root: root}, bin); err != nil || out != "restarted" {
		t.Fatalf("restart: %q %v", out, err)
	}
	if u := installedUnit(t, root); !strings.Contains(u, "\nMemoryMax=536870912\n") || strings.Contains(u, "TasksMax=") {
		t.Fatalf("unit:\n%s", u)
	}
}

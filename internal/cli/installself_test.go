package cli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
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

// daemonFx is one registered factory of the --restart-daemons tests.
type daemonFx struct {
	id, root, dir, label, file string
}

func newDaemonFx(t *testing.T, root string) daemonFx {
	t.Helper()
	dir := filepath.Join(root, ".factory")
	sp, err := serviceFor(dir, root)
	if err != nil {
		t.Fatal(err)
	}
	return daemonFx{id: registry.IDFor(root), root: root, dir: dir, label: sp.Label, file: sp.File}
}

// claimOnBoard leaves one task claimed on the board of the factory dir (no worker is started).
func claimOnBoard(t *testing.T, dir string) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(dir, store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer", Tier: "AUTO"}); err != nil {
			return err
		}
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

// holdDaemonLock holds dir's daemon.lock until the test ends, as a running daemon does.
func holdDaemonLock(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "locks"), 0o755); err != nil {
		t.Fatal(err)
	}
	l, err := lock.Acquire(context.Background(), filepath.Join(dir, "locks", "daemon.lock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Release() })
}

// ageTick writes dir's daemon heartbeat (tick interval `interval`) as if it was last touched `age` ago.
func ageTick(t *testing.T, dir string, interval, age time.Duration) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "locks"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := touchDaemonTick(dir, interval); err != nil {
		t.Fatal(err)
	}
	at := time.Now().Add(-age)
	if err := os.Chtimes(daemonTickFile(dir), at, at); err != nil {
		t.Fatal(err)
	}
}

// unitExecLine and unitPathLine are what a unit written for goos holds for its program and PATH.
func unitExecLine(goos, bin, dir string) string {
	if goos == "darwin" {
		return "<string>" + bin + "</string><string>daemon</string><string>--dir</string><string>" + dir + "</string>"
	}
	return `ExecStart="` + bin + `" daemon --dir ` + dir
}

func unitPathLine(goos, path string) string {
	if goos == "darwin" {
		return "<key>PATH</key><string>" + strings.ReplaceAll(path, "&", "&amp;") + "</string>"
	}
	return "Environment=PATH=" + path
}

// install-self --restart-daemons restarts the daemon of every registered factory on the efk it just
// wrote, as the desktop app does after its startup sync, and leaves a busy daemon alone.
func TestInstallSelfRestartDaemons(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		t.Run(goos, func(t *testing.T) {
			Register("install-self", InstallSelf)
			calls := fakeServices(t, goos)
			unsetEnv(t, "EFK_RUN_ID") // the verb refuses workers: this test is no worker
			unsetEnv(t, "EFK_WORKER_TOKEN")
			to := filepath.Join(t.TempDir(), "bin")
			bin := filepath.Join(to, "efk")
			ext := map[string]string{"linux": ".service", "darwin": ".plist"}[goos]
			read := func(p string) string { b, _ := os.ReadFile(p); return string(b) }

			// installed: a factory whose service `efk daemon install` wrote with this PATH.
			installed := func(name, path string) daemonFx {
				t.Helper()
				root := newRepo(t, t.TempDir(), name)
				if c, _, e := run(t, map[string]string{"PATH": path}, "daemon", "install", "--dir", filepath.Join(root, ".factory")); c != 0 {
					t.Fatal(e)
				}
				return newDaemonFx(t, root)
			}
			registered := func(name string) daemonFx {
				t.Helper()
				root := newRepo(t, t.TempDir(), name)
				if _, err := registry.Upsert(root); err != nil {
					t.Fatal(err)
				}
				return newDaemonFx(t, root)
			}
			// Registry order is the order below.
			idle := installed("idle", "/old/a&b/bin:/usr/bin")
			busy := installed("busy", "/old/busy/bin")
			stopped := installed("stopped", "/old/stopped/bin")
			hung := installed("hung", "/old/hung/bin")
			nosvc := registered("nosvc")
			gone := registered("gone")
			legacy := registered("legacy")
			failing := installed("failing", "/old/failing/bin")
			after := installed("after", to+":/usr/bin") // DIR is already an entry: the PATH stays as it is

			claimOnBoard(t, busy.dir) // a daemon mid-task: lock held, one claimed task, fresh tick
			holdDaemonLock(t, busy.dir)
			ageTick(t, busy.dir, 30*time.Second, 0)
			claimOnBoard(t, stopped.dir) // claimed task and fresh tick, but nobody holds the lock
			ageTick(t, stopped.dir, 30*time.Second, 0)
			claimOnBoard(t, hung.dir) // running with a claimed task, but silent for more than 3 intervals
			holdDaemonLock(t, hung.dir)
			ageTick(t, hung.dir, 10*time.Second, 2*time.Minute)
			if err := os.RemoveAll(gone.root); err != nil {
				t.Fatal(err)
			}
			legacyFile := filepath.Join(filepath.Dir(legacy.file), "io.everythingfactory."+legacy.id+ext)
			mustWrite(t, legacyFile, "x") // a Bun-era service: installed, but with no PATH to keep

			units := []daemonFx{idle, busy, stopped, hung, failing, after}
			before := map[string]string{}
			for _, f := range units {
				before[f.file] = read(f.file)
			}
			unchanged := func(t *testing.T) {
				t.Helper()
				for _, f := range units {
					if read(f.file) != before[f.file] {
						t.Errorf("%s: unit changed", f.id)
					}
				}
			}
			*calls = nil

			t.Run("worker", func(t *testing.T) {
				dir := filepath.Join(t.TempDir(), "bin")
				c, out, e := run(t, map[string]string{"EFK_RUN_ID": "r-1"}, "install-self", "--to", dir, "--skills", "none", "--restart-daemons")
				if c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
					t.Fatalf("%d %s %s", c, out, e)
				}
				if _, err := os.Stat(dir); !os.IsNotExist(err) { // before anything is written, not even DIR
					t.Fatalf("a worker run wrote %s: %v", dir, err)
				}
				if len(*calls) != 0 {
					t.Fatal(*calls)
				}
				unchanged(t)
			})

			t.Run("without the flag", func(t *testing.T) {
				dir := filepath.Join(t.TempDir(), "bin")
				c, out, e := run(t, nil, "install-self", "--to", dir, "--skills", "none")
				if c != 0 || strings.Contains(out, `"daemons"`) {
					t.Fatalf("%d %s %s", c, out, e)
				}
				if _, err := os.Stat(filepath.Join(dir, "efk")); err != nil {
					t.Fatal(err)
				}
				if len(*calls) != 0 {
					t.Fatal(*calls)
				}
				unchanged(t)
			})

			t.Run("nothing is restarted when DIR/efk cannot be written", func(t *testing.T) {
				file := filepath.Join(t.TempDir(), "file")
				mustWrite(t, file, "x")
				if c, out, e := run(t, nil, "install-self", "--to", file, "--skills", "none", "--restart-daemons"); c == 0 {
					t.Fatalf("%d %s %s", c, out, e)
				}
				if len(*calls) != 0 {
					t.Fatal(*calls)
				}
				unchanged(t)
			})

			t.Run("restart", func(t *testing.T) {
				base := serviceRunner
				serviceRunner = func(n string, a ...string) error { // the service manager refuses one factory
					if err := base(n, a...); err != nil {
						return err
					}
					if strings.Contains(strings.Join(a, " "), failing.label) {
						return errors.New("boom")
					}
					return nil
				}
				t.Cleanup(func() { serviceRunner = base })
				c, out, e := run(t, map[string]string{"PATH": "/new/bin:/usr/bin"}, "install-self", "--to", to, "--skills", "none", "--restart-daemons")
				if c != 0 { // a failed factory is a warning, never the exit code
					t.Fatalf("%d %s %s", c, out, e)
				}
				if st, err := os.Stat(bin); err != nil || st.Mode().Perm() != 0o755 {
					t.Fatal(st, err)
				}
				var res struct {
					Daemons *struct{ Restarted, Deferred, Skipped, Warnings []string } `json:"daemons"`
				}
				if err := json.Unmarshal([]byte(out), &res); err != nil || res.Daemons == nil {
					t.Fatalf("no daemons object: %s (%v)", out, err)
				}
				ids := func(fs ...daemonFx) []string {
					s := []string{}
					for _, f := range fs {
						s = append(s, f.id)
					}
					return s
				}
				d := res.Daemons
				if !reflect.DeepEqual(d.Restarted, ids(idle, stopped, hung, legacy, after)) ||
					!reflect.DeepEqual(d.Deferred, ids(busy)) || !reflect.DeepEqual(d.Skipped, ids(nosvc, gone)) {
					t.Fatalf("daemons %+v", *d)
				}
				if len(d.Warnings) != 1 || !strings.HasPrefix(d.Warnings[0], failing.id+": ") || !strings.Contains(d.Warnings[0], "boom") {
					t.Fatalf("warnings %q", d.Warnings)
				}

				// Restarted units run DIR/efk and keep their old PATH, DIR first (once).
				wantPath := map[string]string{
					idle.id:    to + ":/old/a&b/bin:/usr/bin",
					stopped.id: to + ":/old/stopped/bin",
					hung.id:    to + ":/old/hung/bin",
					after.id:   to + ":/usr/bin",
					legacy.id:  to + ":/new/bin:/usr/bin", // no PATH in its file: this process's
				}
				for _, f := range []daemonFx{idle, stopped, hung, after, legacy} {
					if u := read(f.file); !strings.Contains(u, unitExecLine(goos, bin, f.dir)) || !strings.Contains(u, unitPathLine(goos, wantPath[f.id])) {
						t.Errorf("%s unit:\n%s", f.id, u)
					}
				}
				if read(busy.file) != before[busy.file] { // a busy daemon keeps its unit as it was
					t.Errorf("busy unit changed:\n%s", read(busy.file))
				}
				for _, f := range []daemonFx{nosvc, gone} {
					if fileExists(f.file) {
						t.Errorf("%s got a service", f.id)
					}
				}
				if fileExists(legacyFile) {
					t.Error("legacy service file left")
				}

				// The runner saw step 3 for each restarted factory, in registry order, and nothing for
				// the busy and skipped ones. The failing factory stops at the first refused call.
				load := func(f daemonFx) []string {
					if goos == "darwin" {
						return []string{"launchctl unload " + f.file, "launchctl load -w " + f.file}
					}
					return []string{"systemctl --user daemon-reload", "systemctl --user enable " + f.label + ".service", "systemctl --user restart " + f.label + ".service"}
				}
				legacyStop := "systemctl --user disable --now io.everythingfactory." + legacy.id + ".service"
				if goos == "darwin" {
					legacyStop = "launchctl unload " + legacyFile
				}
				want := load(idle)
				for _, more := range [][]string{load(stopped), load(hung), load(legacy), {legacyStop}, load(failing)[:2], load(after)} {
					want = append(want, more...)
				}
				if !reflect.DeepEqual(*calls, want) {
					t.Fatalf("runner calls\n got %q\nwant %q", *calls, want)
				}

				// Re-registering keeps one entry per factory.
				reg, err := registry.Read()
				if err != nil {
					t.Fatal(err)
				}
				var got []string
				for _, e := range reg.Factories {
					got = append(got, e.ID)
				}
				if !reflect.DeepEqual(got, ids(idle, busy, stopped, hung, nosvc, gone, legacy, failing, after)) {
					t.Fatalf("registry %q", got)
				}
			})
		})
	}
}

// With nothing to restart the daemons object still has all four keys, empty; an unreadable
// registry is reported there too instead of looking like "nothing to do".
func TestInstallSelfRestartDaemonsEmptyAndUnreadableRegistry(t *testing.T) {
	Register("install-self", InstallSelf)
	calls := fakeServices(t, "linux")
	unsetEnv(t, "EFK_RUN_ID")
	unsetEnv(t, "EFK_WORKER_TOKEN")
	to := filepath.Join(t.TempDir(), "bin")
	c, out, e := run(t, nil, "install-self", "--to", to, "--skills", "none", "--restart-daemons")
	if c != 0 || !strings.Contains(out, `"daemons":{"restarted":[],"deferred":[],"skipped":[],"warnings":[]}`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	mustWrite(t, os.Getenv("EFK_FACTORIES"), "not json")
	c, out, e = run(t, nil, "install-self", "--to", to, "--skills", "none", "--restart-daemons")
	var res struct {
		Daemons struct{ Warnings []string } `json:"daemons"`
	}
	if err := json.Unmarshal([]byte(out), &res); c != 0 || err != nil || len(res.Daemons.Warnings) != 1 ||
		!strings.Contains(res.Daemons.Warnings[0], "registry") {
		t.Fatalf("%d %s %s (%v)", c, out, e, err)
	}
	if len(*calls) != 0 {
		t.Fatal(*calls)
	}
}

// A restart on a host without a service manager is a per-factory warning, not a failed install.
func TestInstallSelfRestartDaemonsUnsupportedOS(t *testing.T) {
	Register("install-self", InstallSelf)
	calls := fakeServices(t, "linux")
	unsetEnv(t, "EFK_RUN_ID")
	unsetEnv(t, "EFK_WORKER_TOKEN")
	root := newRepo(t, t.TempDir(), "api")
	if _, err := registry.Upsert(root); err != nil {
		t.Fatal(err)
	}
	serviceOS = "plan9"
	c, out, e := run(t, nil, "install-self", "--to", filepath.Join(t.TempDir(), "bin"), "--skills", "none", "--restart-daemons")
	var res struct {
		Daemons struct{ Restarted, Warnings []string } `json:"daemons"`
	}
	if err := json.Unmarshal([]byte(out), &res); c != 0 || err != nil || len(res.Daemons.Restarted) != 0 ||
		len(res.Daemons.Warnings) != 1 || !strings.HasPrefix(res.Daemons.Warnings[0], registry.IDFor(root)+": ") {
		t.Fatalf("%d %s %s (%v)", c, out, e, err)
	}
	if len(*calls) != 0 {
		t.Fatal(*calls)
	}
}

// The restart rule is can_restart in desktop/src-tauri/src/update.rs.
func TestDaemonCanRestart(t *testing.T) {
	now := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	ticked := func(running bool, inFlight int, age time.Duration) daemonState {
		return daemonState{running: running, inFlight: inFlight, tick: now.Add(-age), interval: 30 * time.Second}
	}
	for _, c := range []struct {
		name string
		s    daemonState
		want bool
	}{
		{"stopped, work claimed", ticked(false, 3, 0), true},
		{"running, idle, no tick", daemonState{running: true}, true},
		{"running, idle", ticked(true, 0, 5*time.Second), true},
		{"busy, fresh tick", ticked(true, 2, 10*time.Second), false},
		{"busy, no tick: cannot be proven hung", daemonState{running: true, inFlight: 1}, false},
		{"busy, tick exactly 3 intervals old", ticked(true, 1, 90*time.Second), false},
		{"busy, tick older than 3 intervals", ticked(true, 1, 91*time.Second), true},
	} {
		if got := c.s.canRestart(now); got != c.want {
			t.Errorf("%s: canRestart = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestServicePath(t *testing.T) {
	d := t.TempDir()
	for i, c := range []struct{ name, goos, body, want string }{
		{"systemd", "linux", "[Service]\nEnvironment=PATH=/a:/b c\nExecStart=\"/x/efk\" daemon --dir /r/.factory\n", "/a:/b c"},
		{"systemd, CRLF and indent", "linux", "[Service]\r\n  Environment=PATH=/a:/b\r\n", "/a:/b"},
		{"systemd, other variables only", "linux", "[Service]\nEnvironment=FOO=bar\nExecStart=/x/efk\n", ""},
		{"systemd, empty PATH", "linux", "[Service]\nEnvironment=PATH=\n", ""},
		{"launchd", "darwin", "<key>EnvironmentVariables</key><dict><key>PATH</key><string>/a:/b</string></dict>", "/a:/b"},
		{"launchd, escapes as efk writes them, across lines", "darwin", "<key>PATH</key>\n\t<string>/a&amp;b:/c&lt;d&gt;:&#34;q&#39;</string>", `/a&b:/c<d>:"q'`},
		{"launchd, empty PATH", "darwin", "<key>PATH</key><string></string>", ""},
		{"launchd, no PATH", "darwin", "<key>Label</key><string>x</string>", ""},
	} {
		old := serviceOS
		serviceOS = c.goos
		f := filepath.Join(d, string(rune('a'+i)))
		mustWrite(t, f, c.body)
		got := servicePath(f)
		serviceOS = old
		if got != c.want {
			t.Errorf("%s: servicePath = %q, want %q", c.name, got, c.want)
		}
	}
	if got := servicePath(filepath.Join(d, "missing")); got != "" {
		t.Errorf("unreadable file: %q", got)
	}
}

func TestPathWithDir(t *testing.T) {
	for _, c := range []struct{ path, want string }{
		{"/usr/bin:/bin", "/d:/usr/bin:/bin"},
		{"/d:/usr/bin", "/d:/usr/bin"},
		{"/usr/bin:/d", "/usr/bin:/d"}, // already an entry: left as it is
		{"/usr/bin:/d/", "/usr/bin:/d/"},
		{"", "/d"},
	} {
		if got := pathWithDir(c.path, "/d"); got != c.want {
			t.Errorf("pathWithDir(%q) = %q, want %q", c.path, got, c.want)
		}
	}
}

// `efk daemon install` still loads its service with `enable --now` (a plain start: restarting is
// what --restart-daemons adds) and the same launchctl pair on macOS.
func TestDaemonInstallLoadCommands(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		t.Run(goos, func(t *testing.T) {
			calls := fakeServices(t, goos)
			unsetEnv(t, "EFK_RUN_ID")
			unsetEnv(t, "EFK_WORKER_TOKEN")
			root := newRepo(t, t.TempDir(), "api")
			if c, _, e := run(t, nil, "daemon", "install", "--dir", filepath.Join(root, ".factory")); c != 0 {
				t.Fatal(e)
			}
			f := newDaemonFx(t, root)
			want := []string{"systemctl --user daemon-reload", "systemctl --user enable --now " + f.label + ".service"}
			if goos == "darwin" {
				want = []string{"launchctl unload " + f.file, "launchctl load -w " + f.file}
			}
			if !reflect.DeepEqual(*calls, want) {
				t.Fatalf("got %q want %q", *calls, want)
			}
		})
	}
}

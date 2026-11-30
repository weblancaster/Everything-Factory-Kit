//go:build unix

package worker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/procstat"
)

func TestGroupAliveEPERM(t *testing.T) {
	old := sysKill
	defer func() { sysKill = old }()
	for _, c := range []struct {
		err  error
		want bool
	}{{nil, true}, {syscall.EPERM, true}, {syscall.ESRCH, false}, {syscall.EINVAL, false}} {
		sysKill = func(pid int, sig syscall.Signal) error {
			if pid != -4242 || sig != 0 {
				t.Fatalf("kill(%d,%d)", pid, sig)
			}
			return c.err
		}
		if got := GroupAlive(4242); got != c.want {
			t.Errorf("err %v: alive=%v want %v", c.err, got, c.want)
		}
	}
	if GroupAlive(1) || GroupAlive(0) {
		t.Fatal("pgid <= 1 is never alive")
	}
}

func TestScopeArgvOrdersSystemdRunOutsidePrefix(t *testing.T) {
	s := Spec{MemoryMax: 1 << 30, ScopeName: "efk-r1-task-0-ab12cd34", SliceName: "efk-fac.slice"}
	got := scopeArgv(s, []string{"/usr/bin/bwrap", "--ro-bind", "/", "/", "--", "sh", "-c", "go test"})
	want := []string{"systemd-run", "--user", "--scope", "--quiet", "--slice=efk-fac.slice", "--unit=efk-r1-task-0-ab12cd34",
		"-p", "MemoryMax=1073741824", "--", "/usr/bin/bwrap", "--ro-bind", "/", "/", "--", "sh", "-c", "go test"}
	if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
	for _, a := range got {
		if a == "--collect" {
			t.Fatal("--collect would drop the failed scope before it is queried")
		}
	}
	if g := scopeArgv(Spec{MemoryMax: 1 << 28, ScopeName: "u"}, []string{"x"}); strings.Contains(strings.Join(g, " "), "--slice") {
		t.Fatalf("empty SliceName must not render --slice: %q", g)
	}
}

func TestScopeCgroupPath(t *testing.T) {
	body := []byte("0::/user.slice/user-1000.slice/user@1000.service/efk.slice/efk-a.slice/efk-r1-worker-ab.scope\n")
	if p, ok := scopeCgroupPath(body, "efk-r1-worker-ab"); !ok || !strings.HasSuffix(p, "efk-a.slice/efk-r1-worker-ab.scope") {
		t.Fatal(p, ok)
	}
	for _, bad := range []string{"efk-r1-worker", "worker-ab", "efk-r1-worker-abc"} {
		if _, ok := scopeCgroupPath(body, bad); ok {
			t.Errorf("%q must not match", bad)
		}
	}
	if _, ok := scopeCgroupPath([]byte("12:memory:/x/efk-r1-worker-ab.scope\n"), "efk-r1-worker-ab"); ok {
		t.Fatal("a cgroup v1 line is not a v2 path")
	}
}

func TestVerifyMemoryMax(t *testing.T) {
	const req = 256 << 20
	for _, c := range []struct {
		body string
		ok   bool
	}{
		{"268435456\n", true},
		{"268431360\n", true},   // rounded down one 4 KiB page
		{"268435456", true},     // no newline
		{"268382208\n", true},   // 53248 below
		{"268369920\n", false},  // exactly 65536 below
		{"268435457\n", false},  // above the request
		{"max\n", false},        // no cap
		{"", false},             // unreadable
		{"1073741824\n", false}, // another limit
	} {
		err := verifyMemoryMax(req, []byte(c.body))
		if (err == nil) != c.ok {
			t.Errorf("memory.max %q: err=%v want ok=%v", c.body, err, c.ok)
		}
	}
}

// fakeScope installs fake systemd-run / systemctl and a fake /proc + /sys/fs/cgroup tree.
type fakeScope struct{ dir string }

func newFakeScope(t *testing.T) fakeScope {
	t.Helper()
	dir := t.TempDir()
	run := `#!/bin/sh
echo "$@" >> "$FAKE_DIR/systemd-run.argv"
unit=; mem=; prev=
for a in "$@"; do
  case "$a" in --unit=*) unit=${a#--unit=};; esac
  [ "$prev" = -p ] && mem=${a#MemoryMax=}
  prev=$a
done
if [ -z "$FAKE_NO_SCOPE" ]; then
  mkdir -p "$FAKE_DIR/proc/$$" "$FAKE_DIR/cg/user.slice/$unit.scope"
  printf '%s\n' "${FAKE_MEMMAX:-$mem}" > "$FAKE_DIR/cg/user.slice/$unit.scope/memory.max"
  printf '0::/user.slice/%s.scope\n' "$unit" > "$FAKE_DIR/proc/$$/cgroup.tmp"
  mv "$FAKE_DIR/proc/$$/cgroup.tmp" "$FAKE_DIR/proc/$$/cgroup"
fi
while [ "$1" != -- ]; do shift; done
shift
exec "$@"
`
	ctl := `#!/bin/sh
echo "$@" >> "$FAKE_DIR/systemctl.log"
case "$*" in *" show "*) echo "${FAKE_RESULT:-success}";; esac
exit 0
`
	for n, b := range map[string]string{"systemd-run": run, "systemctl": ctl} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte(b), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("FAKE_DIR", dir)
	set := func(p *string, v string) {
		old := *p
		*p = v
		t.Cleanup(func() { *p = old })
	}
	set(&systemdRunBin, filepath.Join(dir, "systemd-run"))
	set(&systemctlBin, filepath.Join(dir, "systemctl"))
	set(&procRoot, filepath.Join(dir, "proc"))
	set(&cgroupRoot, filepath.Join(dir, "cg"))
	oldOn, oldPoll, oldMax, oldRetry := scopesOn, cgroupPollEvery, cgroupPollMax, oomRetryEvery
	scopesOn, cgroupPollEvery, cgroupPollMax, oomRetryEvery = true, 5*time.Millisecond, 400*time.Millisecond, time.Millisecond
	t.Cleanup(func() { scopesOn, cgroupPollEvery, cgroupPollMax, oomRetryEvery = oldOn, oldPoll, oldMax, oldRetry })
	return fakeScope{dir}
}

func (f fakeScope) read(t *testing.T, name string) string {
	t.Helper()
	b, _ := os.ReadFile(filepath.Join(f.dir, name))
	return string(b)
}

func (f fakeScope) spec(shell string) Spec {
	return Spec{Shell: shell, Dir: f.dir, Env: []string{"PATH=/usr/bin:/bin", "FAKE_DIR=" + f.dir, "FAKE_RESULT=" + os.Getenv("FAKE_RESULT"), "FAKE_MEMMAX=" + os.Getenv("FAKE_MEMMAX"), "FAKE_NO_SCOPE=" + os.Getenv("FAKE_NO_SCOPE")},
		Timeout: 10 * time.Second, MemoryMax: 256 << 20, ScopeName: "efk-r1-task-0-deadbeef", SliceName: "efk-fac.slice"}
}

func TestRunScopedWrapsAndResets(t *testing.T) {
	f := newFakeScope(t)
	spec := f.spec("exit 0")
	spec.Prefix = []string{"/bin/sh", "-c", `exec "$@"`, "bwrap-stand-in"}
	res, err := Run(context.Background(), spec)
	if err != nil || res.Code != 0 || res.OOM {
		t.Fatal(res, err)
	}
	argv := f.read(t, "systemd-run.argv")
	if !strings.HasPrefix(argv, "--user --scope --quiet --slice=efk-fac.slice --unit=efk-r1-task-0-deadbeef -p MemoryMax=268435456 -- /bin/sh -c exec \"$@\" bwrap-stand-in /bin/sh -c exit 0") {
		t.Fatalf("argv %q", argv)
	}
	log := f.read(t, "systemctl.log")
	if !strings.Contains(log, "--user reset-failed efk-r1-task-0-deadbeef.scope") {
		t.Fatalf("no reset-failed: %q", log)
	}
	if strings.Contains(log, " show ") {
		t.Fatalf("a clean exit must not be queried for OOM: %q", log)
	}
}

func TestRunScopedOOMAttribution(t *testing.T) {
	for _, c := range []struct {
		result string
		oom    bool
	}{{"oom-kill", true}, {"success", false}} {
		f := newFakeScope(t)
		t.Setenv("FAKE_RESULT", c.result)
		res, err := Run(context.Background(), f.spec("exit 3")) // not 137: any non-zero exit is queried
		if err != nil || res.Code != 3 || res.OOM != c.oom {
			t.Fatalf("%s: %+v %v", c.result, res, err)
		}
		log := f.read(t, "systemctl.log")
		show := strings.Index(log, "--user show efk-r1-task-0-deadbeef.scope -p Result --value")
		reset := strings.Index(log, "--user reset-failed efk-r1-task-0-deadbeef.scope")
		if show < 0 || reset < show {
			t.Fatalf("%s: want show then reset-failed, got %q", c.result, log)
		}
	}
}

func TestRunScopedCgroupUnavailable(t *testing.T) {
	for name, setup := range map[string]func(*testing.T){
		"memory.max not enforced": func(t *testing.T) { t.Setenv("FAKE_MEMMAX", "max") },
		"never enters its scope":  func(t *testing.T) { t.Setenv("FAKE_NO_SCOPE", "1") },
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakeScope(t)
			setup(t)
			began := time.Now()
			res, err := Run(context.Background(), f.spec("sleep 30"))
			var ee *efkerr.Error
			if !errors.As(err, &ee) || ee.Code != "CGROUP_UNAVAILABLE" {
				t.Fatalf("%+v %v", res, err)
			}
			if time.Since(began) > 5*time.Second {
				t.Fatal("the unconfined worker was left running")
			}
			if !strings.Contains(f.read(t, "systemctl.log"), "reset-failed efk-r1-task-0-deadbeef.scope") {
				t.Fatal("failed scope not reset")
			}
		})
	}
	t.Run("no systemd-run", func(t *testing.T) {
		f := newFakeScope(t)
		systemdRunBin = filepath.Join(f.dir, "missing")
		_, err := Run(context.Background(), f.spec("true"))
		var ee *efkerr.Error
		if !errors.As(err, &ee) || ee.Code != "CGROUP_UNAVAILABLE" {
			t.Fatal(err)
		}
	})
}

type fakeSource struct{ rss int64 }

func (fakeSource) Rusage() (time.Duration, time.Duration, error) { return 0, 0, nil }
func (f fakeSource) Procs(root int) ([]procstat.Proc, error) {
	return []procstat.Proc{{PID: root, RSS: f.rss / 2}, {PID: root + 1, PPID: root, RSS: f.rss/2 + 1}}, nil
}
func (fakeSource) Cgroup() (procstat.Cgroup, bool) { return procstat.Cgroup{}, false }

func TestSoftRSSCapKillsGroup(t *testing.T) {
	oldOn, oldScopes, oldEvery, oldSrc := softCapOn, scopesOn, softCapEvery, softCapSource
	defer func() { softCapOn, scopesOn, softCapEvery, softCapSource = oldOn, oldScopes, oldEvery, oldSrc }()
	softCapOn, scopesOn, softCapEvery = true, false, 10*time.Millisecond
	cases := []struct {
		rss int64
		oom bool
	}{{1 << 30, true}, {1 << 20, false}}
	for _, c := range cases {
		softCapSource = func() procstat.Source { return fakeSource{rss: c.rss} }
		shell := "sleep 30"
		if !c.oom {
			shell = "sleep 0.3"
		}
		began := time.Now()
		res, err := Run(context.Background(), Spec{Shell: shell, Env: []string{"PATH=/usr/bin:/bin"}, Timeout: 20 * time.Second, MemoryMax: 256 << 20})
		if err != nil || res.OOM != c.oom {
			t.Fatalf("rss %d: %+v %v", c.rss, res, err)
		}
		if c.oom && (res.Code != 137 || time.Since(began) > 10*time.Second) {
			t.Fatalf("not killed promptly: %+v after %s", res, time.Since(began))
		}
	}
}

// A real systemd-run --user --scope, when this host can do one. The fakes above are the proof;
// this only shows the real argv is accepted and enforces the cap.
func TestRunRealScopeSmoke(t *testing.T) {
	if err := exec.Command("systemd-run", "--user", "--scope", "--quiet", "true").Run(); err != nil {
		t.Skip("systemd-run --user --scope is unavailable here: " + err.Error())
	}
	spec := Spec{Shell: "exit 7", Env: []string{"PATH=/usr/bin:/bin"}, Timeout: 20 * time.Second, MemoryMax: 256 << 20, ScopeName: "efk-smoke-" + ScopeNonce()}
	res, err := Run(context.Background(), spec)
	if err != nil {
		var ee *efkerr.Error
		if errors.As(err, &ee) && strings.Contains(ee.Message, "memory.max") {
			t.Skip("memory controller not delegated to the user manager: " + err.Error())
		}
		t.Fatal(err)
	}
	if res.Code != 7 || res.OOM {
		t.Fatal(res)
	}
}

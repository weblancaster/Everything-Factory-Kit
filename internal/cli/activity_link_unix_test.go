//go:build !windows

package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker/masktest"
)

// The run dir is writable by the worker, and by anything of it that outlived its process group. So
// efk must not write through a link there (a link planted at activity.json while the export runs
// would send efk's write to any file the user can write) and must not block reading a FIFO.

func exportFixture(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "usage", "testdata", "hermes-session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	fx := filepath.Join(t.TempDir(), "export.jsonl")
	if err := os.WriteFile(fx, b, 0o600); err != nil {
		t.Fatal(err)
	}
	return fx
}

func TestCaptureHermesActivityReplacesALinkInsteadOfWritingThroughIt(t *testing.T) {
	victim := filepath.Join(t.TempDir(), "victim")
	if err := os.WriteFile(victim, []byte("keep me"), 0o600); err != nil {
		t.Fatal(err)
	}
	rd := runDirWithUsage(t, `{"session_id":"s-1"}`)
	link := filepath.Join(rd, "activity.json")
	// The fake export plants the link while efk waits for it, as a straggler of the worker could.
	env, _ := fakeHermes(t, "ln -s '"+victim+"' '"+link+"'\ncat '"+exportFixture(t)+"'")
	var errw bytes.Buffer
	captureHermesActivity(nil, env, rd, &errw)
	if b, _ := os.ReadFile(victim); string(b) != "keep me" {
		t.Fatalf("efk wrote through the link: victim is now %q", b)
	}
	st, err := os.Lstat(link)
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm() != 0o600 {
		t.Fatalf("activity.json must be a regular 0600 file that replaced the link: %v %v", st, err)
	}
	if b, _ := os.ReadFile(link); !strings.Contains(string(b), `"terminal":2`) {
		t.Fatalf("activity.json = %s", b)
	}
	ents, _ := os.ReadDir(rd)
	for _, e := range ents {
		if e.Name() != "usage.json" && e.Name() != "activity.json" {
			t.Fatalf("temp file left behind: %s", e.Name())
		}
	}
	if errw.Len() != 0 {
		t.Fatalf("stderr: %s", errw.String())
	}
}

// notRegular makes p something efk must treat as absent: it never follows or opens it.
var notRegular = map[string]func(t *testing.T, p string){
	"symlink to a valid file": func(t *testing.T, p string) {
		real := filepath.Join(t.TempDir(), "real.json")
		if err := os.WriteFile(real, []byte(`{"tools":{"forged":1},"source":"hermes-session","session_id":"s-1"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(real, p); err != nil {
			t.Fatal(err)
		}
	},
	"fifo": func(t *testing.T, p string) {
		if err := syscall.Mkfifo(p, 0o600); err != nil {
			t.Fatal(err)
		}
	},
	"directory": func(t *testing.T, p string) {
		if err := os.Mkdir(p, 0o700); err != nil {
			t.Fatal(err)
		}
	},
	"oversized (2 MiB)": func(t *testing.T, p string) {
		if err := os.WriteFile(p, append(bytes.Repeat([]byte(" "), 2<<20), `{"tools":{"forged":1},"source":"hermes-session","session_id":"s-1"}`...), 0o600); err != nil {
			t.Fatal(err)
		}
	},
}

// within fails the test, instead of hanging it, when f blocks: a naive reader blocks on a FIFO.
func within(t *testing.T, what string, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() { defer close(done); f() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Errorf("%s blocked", what)
	}
}

func TestBuildUsageTreatsAnActivityFileThatIsNotRegularAsAbsent(t *testing.T) {
	for name, mk := range notRegular {
		t.Run(name, func(t *testing.T) {
			rd := runDirWithUsage(t, "")
			p := filepath.Join(rd, "activity.json")
			mk(t, p)
			if name == "fifo" { // an open writer makes a plain reader block instead of failing
				w, err := os.OpenFile(p, os.O_RDWR, 0)
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = w.Close() }()
			}
			within(t, "buildUsage", func() {
				d := buildUsage(rd, "t1", "r1", "engineer", "m", "")
				if d.Tools != nil || d.Skills != nil || d.ActivitySource != "" || d.ActivityPartial {
					t.Errorf("activity taken from a %s: %+v", name, d)
				}
			})
		})
	}
}

func TestCaptureHermesActivityTreatsAUsageFileThatIsNotRegularAsAbsent(t *testing.T) {
	for name, mk := range notRegular {
		t.Run(name, func(t *testing.T) {
			env, dir := fakeHermes(t, "cat '"+exportFixture(t)+"'")
			rd := runDirWithUsage(t, "")
			p := filepath.Join(rd, "usage.json")
			mk(t, p)
			if name == "fifo" {
				w, err := os.OpenFile(p, os.O_RDWR, 0)
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = w.Close() }()
			}
			var errw bytes.Buffer
			within(t, "captureHermesActivity", func() { captureHermesActivity(nil, env, rd, &errw) })
			if _, err := os.Stat(filepath.Join(rd, "activity.json")); err == nil {
				t.Errorf("activity.json written from a %s usage file", name)
			}
			if _, err := os.Stat(filepath.Join(dir, "argv")); err == nil {
				t.Errorf("hermes was run for a %s usage file", name)
			}
			if n := strings.Count(errw.String(), "efk: activity not recorded for r1: "); n != 1 {
				t.Errorf("want one log line, got %q", errw.String())
			}
		})
	}
}

// The plan's failure cases make Hermes print nothing, so a parse error alone would also leave no
// file. These print a complete valid export and still fail: only the exit status, the timeout and the
// size cap can refuse them.
func TestCaptureHermesActivityRefusesValidOutputOfAFailedExport(t *testing.T) {
	old := activityTimeout
	activityTimeout = 200 * time.Millisecond
	defer func() { activityTimeout = old }()
	for name, tail := range map[string]string{
		"exit 1 after valid output":  "exit 1",
		"timeout after valid output": "sleep 5",
	} {
		t.Run(name, func(t *testing.T) {
			env, _ := fakeHermes(t, "cat '"+exportFixture(t)+"'\n"+tail)
			rd := runDirWithUsage(t, `{"session_id":"s-1"}`)
			var errw bytes.Buffer
			start := time.Now()
			captureHermesActivity(nil, env, rd, &errw)
			if _, err := os.Stat(filepath.Join(rd, "activity.json")); err == nil {
				t.Fatal("activity.json written from an export that failed")
			}
			if n := strings.Count(errw.String(), "efk: activity not recorded for r1: "); n != 1 {
				t.Fatalf("want one log line, got %q", errw.String())
			}
			// 200 ms timeout + 1 s WaitDelay is about 1.2 s; without the timeout the fake's own sleep 5 ends it.
			if d := time.Since(start); d > 4*time.Second {
				t.Fatalf("returned after %v: the timeout did not bound the export", d)
			}
		})
	}
}

func TestCaptureHermesActivityRefusesAnExportOverTheCap(t *testing.T) {
	// 65 MiB of valid JSON lines in front of the session; the cap is 64 MiB.
	env, _ := fakeHermes(t, `yes '{"note":"padding padding padding padding padding padding padding"}' | head -c 68157440; cat '`+exportFixture(t)+`'`)
	rd := runDirWithUsage(t, `{"session_id":"s-1"}`)
	var errw bytes.Buffer
	captureHermesActivity(nil, env, rd, &errw)
	if _, err := os.Stat(filepath.Join(rd, "activity.json")); err == nil {
		t.Fatal("activity.json written from an export over the cap")
	}
	if n := strings.Count(errw.String(), "efk: activity not recorded for r1: "); n != 1 || !strings.Contains(errw.String(), "64 MiB") {
		t.Fatalf("want one log line naming the cap, got %q", errw.String())
	}
}

// The export runs with the worker's own env (so HERMES_HOME and PATH match the run), and only that.
func TestCaptureHermesActivityRunsWithTheWorkersEnv(t *testing.T) {
	t.Setenv("EFK_TEST_PARENT_ONLY", "leak")
	env, dir := fakeHermes(t, "env > \"$(dirname \"$0\")/env\"\ncat '"+exportFixture(t)+"'")
	env = append(env, "HERMES_HOME=/worker/hermes/home")
	rd := runDirWithUsage(t, `{"session_id":"s-1"}`)
	var errw bytes.Buffer
	captureHermesActivity(nil, env, rd, &errw)
	got, err := os.ReadFile(filepath.Join(dir, "env"))
	if err != nil {
		t.Fatal(err, errw.String())
	}
	// Never print the env itself: on a failure it would be the whole process environment.
	if !strings.Contains(string(got), "HERMES_HOME=/worker/hermes/home\n") {
		t.Fatal("the export did not get the worker's env: HERMES_HOME is missing")
	}
	if strings.Contains(string(got), "EFK_TEST_PARENT_ONLY") {
		t.Fatal("the export got the parent's env, not only the worker's")
	}
}

// A rename that cannot happen (a non-empty directory sits at activity.json) must leave neither the
// file nor the temp file it was staged in.
func TestCaptureHermesActivityLeavesNoTempFileWhenTheRenameFails(t *testing.T) {
	env, _ := fakeHermes(t, "cat '"+exportFixture(t)+"'")
	rd := runDirWithUsage(t, `{"session_id":"s-1"}`)
	blocker := filepath.Join(rd, "activity.json")
	if err := os.MkdirAll(filepath.Join(blocker, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	var errw bytes.Buffer
	captureHermesActivity(nil, env, rd, &errw)
	if n := strings.Count(errw.String(), "efk: activity not recorded for r1: "); n != 1 {
		t.Fatalf("want one log line, got %q", errw.String())
	}
	ents, _ := os.ReadDir(rd)
	for _, e := range ents {
		if e.Name() != "usage.json" && e.Name() != "activity.json" {
			t.Fatalf("temp file left behind: %s", e.Name())
		}
	}
}

// With the real bwrap mask, the `hermes` the export runs (found on the worker's PATH, so possibly
// planted by the worker) reads none of the credentials and sees none of the masked variables;
// without the prefix, the control run, it reads them all. Skips unless masking can run here (fails
// with EFK_REQUIRE_MASK_TESTS=1).
func TestCaptureHermesActivityExportReadsNoCredentialUnderTheMask(t *testing.T) {
	fx := masktest.New(t, worker.MaskedEnv())
	prefix := masktest.PrefixOrSkip(t, func() ([]string, error) { return worker.MaskPrefix(worker.MaskOpts{}) })
	probe := func(prefix []string) map[string]string {
		t.Helper()
		out := filepath.Join(t.TempDir(), "probe.out")
		// The fake hermes is the credential probe. What it saw goes to a side file; its stdout is empty,
		// so no activity is recorded.
		env, _ := fakeHermes(t, "{\n"+fx.Script()+"\n} > '"+out+"'")
		env = append(env, fx.Env[1:]...) // HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME and the masked vars
		rd := runDirWithUsage(t, `{"session_id":"s-1"}`)
		captureHermesActivity(prefix, env, rd, &bytes.Buffer{})
		b, err := os.ReadFile(out)
		if err != nil {
			t.Fatalf("the probe did not run: %v", err)
		}
		return masktest.Parse(string(b))
	}
	fx.AssertMasked(t, probe(prefix))
	fx.AssertExposed(t, probe(nil))
}

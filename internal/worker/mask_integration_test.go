//go:build unix

package worker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker/masktest"
)

// Under the production mask a worker reads 0 bytes from every masked location class and sees
// none of the masked variables; the same probe without the mask reads them all. Skips (with the
// reason) where bubblewrap cannot run, unless EFK_REQUIRE_MASK_TESTS=1.
func TestMaskIntegrationWorkerReadsNoCredential(t *testing.T) {
	fx := masktest.New(t, MaskedEnv()) // before MaskPrefix: it masks the fixture's HOME
	prefix := masktest.PrefixOrSkip(t, MaskPrefix)
	probe := func(prefix []string) map[string]string {
		t.Helper()
		var log strings.Builder
		res, err := Run(context.Background(), Spec{Prefix: prefix, Shell: fx.Script(), Dir: t.TempDir(), Env: fx.Env, Log: &log, Timeout: time.Minute})
		if err != nil || res.Code != 0 {
			t.Fatalf("probe: %v %+v\n%s", err, res, log.String())
		}
		return masktest.Parse(log.String())
	}
	masked := probe(prefix)
	fx.AssertMasked(t, masked)
	t.Logf("masked: %v", masked)
	exposed := probe(nil)
	fx.AssertExposed(t, exposed)
	t.Logf("unmasked: %v", exposed)
}

// Under the mask a run has its own PID namespace: this test process (and so the EFK daemon, its
// worktrees' unmasked view via /proc/<pid>/root, and its environment) is invisible to it.
func TestMaskIntegrationHidesOtherProcesses(t *testing.T) {
	prefix := masktest.PrefixOrSkip(t, MaskPrefix)
	self := strconv.Itoa(os.Getpid())
	script := "if [ -e /proc/" + self + "/root ]; then echo self=visible; else echo self=hidden; fi; " +
		"n=0; for d in /proc/[0-9]*; do n=$((n+1)); done; echo pids=$n"
	var log strings.Builder
	res, err := Run(context.Background(), Spec{Prefix: prefix, Shell: script, Dir: t.TempDir(),
		Env: []string{"PATH=" + os.Getenv("PATH")}, Log: &log, Timeout: time.Minute})
	if err != nil || res.Code != 0 {
		t.Fatalf("probe: %v %+v\n%s", err, res, log.String())
	}
	out := log.String()
	if !strings.Contains(out, "self=hidden") {
		t.Fatalf("the masked run can see this process (pid %s):\n%s", self, out)
	}
	var n int
	if _, err := fmt.Sscanf(out[strings.Index(out, "pids=")+len("pids="):], "%d", &n); err != nil || n > 10 {
		t.Fatalf("the masked run sees %d processes (want only its own, <= 10):\n%s", n, out)
	}
	t.Logf("masked run: %s", strings.TrimSpace(out))
}

// Timeout and cancel under the mask leave nothing behind: no process in the run's group and no
// bwrap child of this process.
func TestMaskIntegrationTeardown(t *testing.T) {
	prefix := masktest.PrefixOrSkip(t, MaskPrefix)
	for _, mode := range []string{"timeout", "cancel"} {
		t.Run(mode, func(t *testing.T) {
			marker := filepath.Join(t.TempDir(), "started")
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var pgid int
			leader := ""
			spec := Spec{Prefix: prefix, Shell: "echo up > " + marker + "; sleep 300 & sleep 300", Env: []string{"PATH=" + os.Getenv("PATH")},
				Timeout: time.Minute, OnStart: func(pg int) {
					pgid = pg
					b, _ := os.ReadFile("/proc/" + strconv.Itoa(pg) + "/comm")
					leader = strings.TrimSpace(string(b))
				}}
			if mode == "timeout" {
				spec.Timeout = time.Second
			} else {
				go func() { time.Sleep(time.Second); cancel() }()
			}
			start := time.Now()
			res, err := Run(ctx, spec)
			if err != nil || (mode == "timeout" && !res.TimedOut) || (mode == "cancel" && !res.Stopped) {
				t.Fatalf("%v %+v", err, res)
			}
			if took := time.Since(start); took > 20*time.Second {
				t.Fatalf("Run took %s", took)
			}
			if _, err := os.Stat(marker); err != nil {
				t.Fatalf("the command never ran under the mask: %v", err)
			}
			if leader != "bwrap" {
				t.Fatalf("group leader is %q, not bwrap", leader)
			}
			// Group members SIGKILLed by Run disappear once reaped by their new parent.
			deadline := time.Now().Add(5 * time.Second)
			for {
				err := syscall.Kill(-pgid, 0)
				if errors.Is(err, syscall.ESRCH) {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("group %d still has members after Run returned: kill(-%d, 0) = %v", pgid, pgid, err)
				}
				time.Sleep(20 * time.Millisecond)
			}
			if kids := bwrapChildren(); len(kids) > 0 {
				t.Fatalf("bwrap children of the test process remain: %v", kids)
			}
		})
	}
}

// bwrapChildren lists processes named bwrap whose parent is this test process.
func bwrapChildren() []string {
	ents, _ := os.ReadDir("/proc")
	me := strconv.Itoa(os.Getpid())
	var out []string
	for _, e := range ents {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		b, err := os.ReadFile(filepath.Join("/proc", e.Name(), "stat"))
		if err != nil {
			continue
		}
		s := string(b)
		i, j := strings.IndexByte(s, '('), strings.LastIndexByte(s, ')')
		if i < 0 || j < i {
			continue
		}
		f := strings.Fields(s[j+1:]) // state, ppid, …
		if s[i+1:j] == "bwrap" && len(f) > 1 && f[1] == me {
			out = append(out, fmt.Sprintf("pid %s state %s", e.Name(), f[0]))
		}
	}
	return out
}

//go:build linux

package cli

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// pidHook is a hook that records "<pid> <starttime> <child pid> <child starttime>" of itself and
// its sleep child in a file (atomically), then waits.
func pidHook(pidfile string) string {
	return `#!/bin/sh
st() { sed 's/.*) //' /proc/$1/stat | cut -d' ' -f20; }
sleep 300 &
child=$!
echo "$$ $(st $$) $child $(st $child)" > '` + pidfile + `.tmp'
mv '` + pidfile + `.tmp' '` + pidfile + `'
wait
`
}

type proc struct {
	pid   int
	start string
}

func readProcs(t *testing.T, pidfile string) []proc {
	t.Helper()
	f := strings.Fields(readFile(t, pidfile))
	if len(f) != 4 {
		t.Fatalf("pid file = %q", f)
	}
	var ps []proc
	for i := 0; i < 4; i += 2 {
		n, err := strconv.Atoi(f[i])
		if err != nil {
			t.Fatal(err)
		}
		ps = append(ps, proc{n, f[i+1]})
	}
	return ps
}

// gone: signal 0 fails, or the process is a zombie, or its start time differs from the recorded one.
func (p proc) gone() bool {
	if syscall.Kill(p.pid, 0) != nil {
		return true
	}
	b, err := os.ReadFile("/proc/" + strconv.Itoa(p.pid) + "/stat")
	if err != nil {
		return true
	}
	rest := string(b[strings.LastIndex(string(b), ") ")+2:])
	f := strings.Fields(rest)
	return len(f) < 20 || f[0] == "Z" || f[19] != p.start
}

func waitGone(t *testing.T, ps []proc, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for _, p := range ps {
		for !p.gone() {
			if time.Now().After(deadline) {
				t.Fatalf("process %d (start %s) still alive after %v", p.pid, p.start, within)
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
}

func TestCheckoutSyncHookTimeout(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	checkoutHookTimeout = 2 * time.Second
	pidfile := filepath.Join(t.TempDir(), "pids")
	hook := e.installHook(t, pidHook(pidfile))
	e.terminalRelease(t, "c.a")
	began := time.Now()
	e.tick(t)
	if d := time.Since(began); d > 10*time.Second {
		t.Fatalf("the hook ran %v", d)
	}
	waitGone(t, readProcs(t, pidfile), 5*time.Second)
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"), ckWant("checkout_hook", "hook", hook, "reason", "timeout", "output", ""))
	if e.co(t) != e.adv["c.a"] || gitIn(t, ".", "status", "--porcelain") != "" {
		t.Fatal("checkout not clean at the fast-forwarded commit")
	}
	if _, err := os.Stat(filepath.Join(e.root, ".git", "index.lock")); err == nil {
		t.Fatal(".git/index.lock exists")
	}
}

func TestCheckoutSyncHookCancelled(t *testing.T) {
	e := ckSetup(t)
	old := e.co(t)
	pidfile := filepath.Join(t.TempDir(), "pids")
	hook := e.installHook(t, pidHook(pidfile))
	e.terminalRelease(t, "c.a")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		for {
			if _, err := os.Stat(pidfile); err == nil {
				cancel()
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()
	if err := e.tryTick(t, ctx); err != nil {
		t.Fatal(err)
	}
	cancelled := time.Now()
	waitGone(t, readProcs(t, pidfile), 5*time.Second)
	if d := time.Since(cancelled); d > 5*time.Second {
		t.Fatalf("took %v", d)
	}
	e.wantCk(t, e.synced(t, old, e.adv["c.a"], "c.a"), ckWant("checkout_hook", "hook", hook, "reason", "cancelled", "output", ""))
	if e.co(t) != e.adv["c.a"] {
		t.Fatal("fast-forward did not stand")
	}
}

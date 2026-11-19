package lock

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSecondAcquireTimesOut(t *testing.T) {
	p := filepath.Join(t.TempDir(), "board.lock")
	l, err := Acquire(context.Background(), p)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Release()
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := Acquire(ctx, p); !errors.Is(err, ErrLocked) {
		t.Fatalf("got %v", err)
	}
}

func TestReleaseThenAcquire(t *testing.T) {
	p := filepath.Join(t.TempDir(), "board.lock")
	l, err := Acquire(context.Background(), p)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Release(); err != nil {
		t.Fatal(err)
	}
	l2, err := Acquire(context.Background(), p)
	if err != nil {
		t.Fatal(err)
	}
	_ = l2.Release()
}

// TestHelperHold is run in a child process: acquire, signal, then die without releasing.
func TestHelperHold(t *testing.T) {
	if os.Getenv("EFK_HOLD") != "1" {
		t.Skip("helper")
	}
	if _, err := Acquire(context.Background(), os.Getenv("EFK_LOCK_PATH")); err != nil {
		os.Exit(2)
	}
	_, _ = os.Stdout.WriteString("HELD\n")
	time.Sleep(200 * time.Millisecond)
	os.Exit(1)
}

func TestCrashReleases(t *testing.T) {
	p := filepath.Join(t.TempDir(), "board.lock")
	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperHold$")
	cmd.Env = append(os.Environ(), "EFK_HOLD=1", "EFK_LOCK_PATH="+p)
	out, _ := cmd.Output()
	if !strings.Contains(string(out), "HELD") {
		t.Fatalf("helper did not hold: %q", out)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	l, err := Acquire(ctx, p)
	if err != nil {
		t.Fatalf("lock not released after crash: %v", err)
	}
	_ = l.Release()
}

func TestHeldProbeNeverCreatesAndSeesHolder(t *testing.T) {
	p := filepath.Join(t.TempDir(), "daemon.lock")
	if Held(p) {
		t.Fatal("missing file reported held")
	}
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("probe created the lock file")
	}
	l, err := Acquire(context.Background(), p)
	if err != nil {
		t.Fatal(err)
	}
	if !Held(p) {
		t.Fatal("held lock not seen")
	}
	_ = l.Release()
	if Held(p) {
		t.Fatal("released lock reported held")
	}
}

func TestProbeUnreadableIsUnknown(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads anything")
	}
	p := filepath.Join(t.TempDir(), "daemon.lock")
	if err := os.WriteFile(p, nil, 0o000); err != nil {
		t.Fatal(err)
	}
	if _, err := Probe(p); err == nil {
		t.Fatal("unreadable lock reported as known")
	}
	if held, err := Probe(filepath.Join(t.TempDir(), "missing")); held || err != nil {
		t.Fatalf("missing file: got %v %v", held, err)
	}
}

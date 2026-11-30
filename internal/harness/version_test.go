package harness

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func stubExec(t *testing.T, fn func(context.Context, string) ([]byte, error)) {
	t.Helper()
	old := versionExec
	versionExec = fn
	t.Cleanup(func() { versionExec = old })
}

func TestVersionFirstStdoutLine(t *testing.T) {
	// hermes prints a multi-line block on stdout; its stale-gateway warning is on stderr and the
	// real exec discards it, so the seam only ever sees stdout.
	stubExec(t, func(context.Context, string) ([]byte, error) {
		return []byte("\n  \nHermes Agent v0.9.1 (2026.11.20)\nProject: /opt/hermes\nPython: 3.12\n"), nil
	})
	if got := Version(context.Background(), "/bin/hermes"); got != "Hermes Agent v0.9.1 (2026.11.20)" {
		t.Fatalf("got %q", got)
	}
}

func TestVersionRealExecIgnoresStderr(t *testing.T) {
	dir := t.TempDir()
	bin := writeScript(t, dir, "hermes", "echo 'WARNING: gateway stale' >&2\necho 'Hermes Agent v1'\necho 'extra'\n")
	if got := Version(context.Background(), bin); got != "Hermes Agent v1" {
		t.Fatalf("got %q", got)
	}
}

func TestVersionFailureAndSanitize(t *testing.T) {
	stubExec(t, func(context.Context, string) ([]byte, error) { return []byte("v1"), errors.New("exit 1") })
	if got := Version(context.Background(), "x"); got != "" {
		t.Fatalf("failure: got %q", got)
	}
	stubExec(t, func(context.Context, string) ([]byte, error) {
		return []byte("\x1b[31mv2\x07 \xff" + strings.Repeat("é", 100) + "\n"), nil
	})
	got := Version(context.Background(), "x")
	if len(got) > versionMaxLen || strings.ContainsAny(got, "\x1b\x07\xff") || !strings.HasPrefix(got, "[31mv2 ") {
		t.Fatalf("got %q (%d bytes)", got, len(got))
	}
	if got[len(got)-2:] != "é" {
		t.Fatalf("cut mid-rune: %q", got)
	}
}

func TestVersionTimeout(t *testing.T) {
	stubExec(t, func(ctx context.Context, _ string) ([]byte, error) {
		<-ctx.Done()
		return []byte("late"), ctx.Err()
	})
	old := versionTimeout
	versionTimeout = 50 * time.Millisecond
	t.Cleanup(func() { versionTimeout = old })
	if got := Version(context.Background(), "x"); got != "" {
		t.Fatalf("got %q", got)
	}
}

func TestVersionInflightDedup(t *testing.T) {
	const n = 10
	var execs atomic.Int32
	release := make(chan struct{})
	stubExec(t, func(context.Context, string) ([]byte, error) {
		execs.Add(1)
		<-release
		return []byte("v3\n"), nil
	})
	base := versionJoined.Load()
	var wg sync.WaitGroup
	got := make([]string, n)
	for i := range got {
		wg.Add(1)
		go func() { defer wg.Done(); got[i] = Version(context.Background(), "/same/bin") }()
	}
	deadline := time.Now().Add(5 * time.Second)
	for versionJoined.Load()-base < n-1 {
		if time.Now().After(deadline) {
			t.Fatal("followers never joined")
		}
		time.Sleep(time.Millisecond)
	}
	close(release)
	wg.Wait()
	if e := execs.Load(); e != 1 {
		t.Fatalf("execs = %d, want 1", e)
	}
	for _, g := range got {
		if g != "v3" {
			t.Fatalf("got %v", got)
		}
	}
	versionMu.Lock()
	left := len(versionInflight)
	versionMu.Unlock()
	if left != 0 {
		t.Fatalf("%d in-flight entries left", left)
	}
}

func TestVersionNoStaleCache(t *testing.T) {
	dir := t.TempDir()
	bin := writeScript(t, dir, "pi", "cat \""+dir+"/current\"\n")
	writeFile(t, dir+"/current", "1.5.2\n")
	if got := Version(context.Background(), bin); got != "1.5.2" {
		t.Fatalf("first: %q", got)
	}
	writeFile(t, dir+"/current", "1.6.0\n") // same path, same script mtime
	if got := Version(context.Background(), bin); got != "1.6.0" {
		t.Fatalf("second: %q (stale cache)", got)
	}
}

func writeFile(t *testing.T, p, body string) {
	t.Helper()
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

func writeScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	writeFile(t, p, "#!/bin/sh\n"+body)
	return p
}

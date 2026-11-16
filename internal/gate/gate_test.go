package gate

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func env() []string { return []string{"PATH=" + os.Getenv("PATH")} }

func TestRunPassFail(t *testing.T) {
	d := t.TempDir()
	r, err := Run(context.Background(), Spec{Commands: map[string]string{"b": "exit 3", "a": "true"}, Dir: d, Env: env(), Slots: 1, LockDir: filepath.Join(d, "locks")})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(r.Failed, ",") != "b" || r.Codes["b"] != 3 || r.Codes["a"] != 0 || r.OK() {
		t.Fatalf("%+v", r)
	}
	r, _ = Run(context.Background(), Spec{Commands: map[string]string{"a": "true"}, Dir: d, Env: env(), Slots: 1, LockDir: filepath.Join(d, "locks")})
	if !r.OK() {
		t.Fatalf("%+v", r)
	}
}

func TestSkip(t *testing.T) {
	d := t.TempDir()
	r, _ := Run(context.Background(), Spec{Commands: map[string]string{"x": "false"}, Skip: []string{"x"}, Dir: d, Env: env(), Slots: 1, LockDir: d})
	if !r.OK() || len(r.Skipped) != 1 {
		t.Fatalf("%+v", r)
	}
}

// overlap runs two gate sets concurrently; each appends start/end markers to a shared file.
func overlap(t *testing.T, slots int) bool {
	d := t.TempDir()
	trace := filepath.Join(d, "trace")
	cmd := "echo s >> " + trace + "; sleep 0.3; echo e >> " + trace
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := Run(context.Background(), Spec{Commands: map[string]string{"g": cmd}, Dir: d, Env: env(), Slots: slots, LockDir: filepath.Join(d, "locks")}); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	b, _ := os.ReadFile(trace)
	return strings.Join(strings.Fields(string(b)), "") == "sse"+"e"
}

func TestMaxConcurrentGates(t *testing.T) {
	if overlap(t, 1) {
		t.Fatal("slots=1 overlapped")
	}
	if !overlap(t, 2) {
		t.Fatal("slots=2 did not overlap")
	}
}

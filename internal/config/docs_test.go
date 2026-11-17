package config

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDocs(t *testing.T) {
	d := Docs()
	for _, want := range []string{
		"| `retries.max_attempts` | integer | safety | 2 |",
		"| `limits.lock_wait_ms` | integer | operational | 30000 |",
		"| `limits.max_workers` | integer | operational | 1 |",
		"| `roles.*.model` | string | operational (producer) / safety (checker) |",
		"| `gates.commands` | object | safety |",
		"| `policies` | object | safety |",
	} {
		if !strings.Contains(d, want) {
			t.Errorf("missing %q", want)
		}
	}
	if os.Getenv("EFK_UPDATE_DOCS") == "1" {
		_ = os.WriteFile("../../docs/reference-config.md", []byte(d), 0o644)
	}
	b, err := os.ReadFile("../../docs/reference-config.md")
	if err != nil || string(b) != d {
		t.Fatal("docs/reference-config.md is stale: run `EFK_UPDATE_DOCS=1 go test ./internal/config -run TestDocs`")
	}
}

func TestWatch(t *testing.T) {
	p := filepath.Join(t.TempDir(), "efk.yaml")
	if err := os.WriteFile(p, []byte("name: a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	var n atomic.Int32
	done := make(chan error)
	go func() { done <- Watch(ctx, p, 10*time.Millisecond, func() { n.Add(1) }) }()
	time.Sleep(50 * time.Millisecond)
	if n.Load() != 0 {
		t.Fatal("no change, no callback")
	}
	if err := os.WriteFile(p, []byte("name: abc\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for n.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if n.Load() != 1 {
		t.Fatalf("callbacks: %d", n.Load())
	}
	cancel()
	if err := <-done; err != context.Canceled {
		t.Fatal(err)
	}
}

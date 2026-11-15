package eventlog

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestBlobDedup(t *testing.T) {
	b := Blobs{Dir: filepath.Join(t.TempDir(), "blobs", "sha256")}
	h1, err := b.Put([]byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	h2, err := b.Put([]byte("hello"))
	if err != nil || h1 != h2 {
		t.Fatalf("%v %s %s", err, h1, h2)
	}
	ents, _ := os.ReadDir(b.Dir)
	if len(ents) != 1 {
		t.Fatalf("want 1 file, got %d", len(ents))
	}
	got, err := b.Get(h1)
	if err != nil || string(got) != "hello" {
		t.Fatalf("%v %q", err, got)
	}
}

func TestBlobTampered(t *testing.T) {
	b := Blobs{Dir: t.TempDir()}
	h, err := b.Put([]byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(b.Dir, h)
	if err := os.Chmod(p, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("evil"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Get(h); !errors.Is(err, ErrTampered) {
		t.Fatalf("got %v", err)
	}
}

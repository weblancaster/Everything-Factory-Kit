package eventlog

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// rewriteLine applies f to line i (0-based) of the log at p.
func rewriteLine(t *testing.T, p string, i int, f func(string) string) {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.SplitAfter(string(b), "\n")
	lines[i] = f(lines[i])
	if err := os.WriteFile(p, []byte(strings.Join(lines, "")), 0o644); err != nil {
		t.Fatal(err)
	}
}

// Review #293-2: bytes the struct drops must still be covered by the hash.
func TestNonCanonicalLineTampered(t *testing.T) {
	cases := map[string]func(string) string{
		"extra field":     func(s string) string { return strings.Replace(s, `{"v":3,`, `{"approved":true,"v":3,`, 1) },
		"case-folded key": func(s string) string { return strings.Replace(s, `"event":`, `"EVENT":`, 1) },
		"duplicate key":   func(s string) string { return strings.Replace(s, `"seq":2,`, `"seq":2,"seq":2,`, 1) },
	}
	for name, f := range cases {
		t.Run(name, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "events.jsonl")
			writeLog(t, p, 3, nil)
			rewriteLine(t, p, 1, f)
			if _, _, err := collect(t, p, 0, ""); !errors.Is(err, ErrChain) {
				t.Fatalf("got %v, want ErrChain", err)
			}
		})
	}
}

// Review #293-4: the first event must be seq 1, and seq must advance even from 0.
func TestFirstSeqMustBeOne(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	e := Event{V: 3, Seq: 7, Type: "task_queued"}
	_ = Seal(&e, "")
	b, _ := json.Marshal(e)
	_ = os.WriteFile(p, append(b, '\n'), 0o644)
	if _, _, err := collect(t, p, 0, ""); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("got %v", err)
	}
}

func TestZeroSeqsCorrupt(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	var buf bytes.Buffer
	prev := ""
	for i := 0; i < 3; i++ {
		e := Event{V: 3, Seq: 0, Type: "task_queued"}
		_ = Seal(&e, prev)
		prev = e.Hash
		b, _ := json.Marshal(e)
		buf.Write(append(b, '\n'))
	}
	_ = os.WriteFile(p, buf.Bytes(), 0o644)
	if _, _, err := collect(t, p, 0, ""); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("got %v", err)
	}
}

func TestResumeChecksFirstSeq(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	offs, hashes := writeLog(t, p, 3, nil)
	err := ReadFrom(context.Background(), p, offs[2], hashes[1], 5, func(Event, int64) error { return nil })
	if !errors.Is(err, ErrCorrupt) {
		t.Fatalf("got %v", err)
	}
}

// Review #293-3: a torn tail larger than the 1 MiB window must be removed entirely.
func TestAppendTruncatesHugeTornTail(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	prev := appendN(t, p, 1, 2, "")
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	_, _ = f.WriteString(`{"partial` + strings.Repeat("x", 3<<20))
	_ = f.Close()
	appendN(t, p, 3, 3, prev)
	got, _, err := collect(t, p, 0, "")
	if err != nil || len(got) != 3 {
		t.Fatalf("%v %d", err, len(got))
	}
}

// Review #293-5: concurrent Put of the same body must not fail.
func TestBlobConcurrentPut(t *testing.T) {
	for round := 0; round < 30; round++ {
		b := Blobs{Dir: filepath.Join(t.TempDir(), "blobs")}
		var wg sync.WaitGroup
		errs := make(chan error, 8)
		for i := 0; i < 8; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, err := b.Put([]byte("same body")); err != nil {
					errs <- err
				}
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			t.Fatalf("round %d: %v", round, err)
		}
	}
}

// Review #293-6: an empty/corrupt blob left by a crash is repaired by the next Put.
func TestBlobRepairsCorruptFile(t *testing.T) {
	b := Blobs{Dir: filepath.Join(t.TempDir(), "blobs")}
	h, err := b.Put([]byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(b.Dir, h)
	_ = os.Chmod(p, 0o644)
	_ = os.WriteFile(p, nil, 0o644)
	if _, err := b.Put([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	if got, err := b.Get(h); err != nil || string(got) != "hello" {
		t.Fatalf("%v %q", err, got)
	}
}

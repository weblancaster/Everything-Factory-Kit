package eventlog

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// writeLog writes n sealed events directly (no Append) and returns line offsets and hashes.
func writeLog(t testing.TB, path string, n int, data []byte) (offs []int64, hashes []string) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	w := bufio.NewWriter(f)
	prev, off := "", int64(0)
	for i := 1; i <= n; i++ {
		e := Event{V: 3, Seq: uint64(i), StateVersion: uint64(i), TS: time.Unix(int64(i), 0).UTC(), Type: "task_queued", Actor: Actor{Kind: "agent", ID: "a1"}, Data: data}
		if err := Seal(&e, prev); err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(e)
		offs = append(offs, off)
		hashes = append(hashes, e.Hash)
		n, _ := w.Write(append(b, '\n'))
		off += int64(n)
		prev = e.Hash
	}
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return offs, hashes
}

func collect(t *testing.T, path string, off int64, prev string) ([]Event, int64, error) {
	t.Helper()
	var got []Event
	var last int64
	err := ReadFrom(context.Background(), path, off, prev, prevSeqAt(path, off), func(e Event, next int64) error {
		got = append(got, e)
		last = next
		return nil
	})
	return got, last, err
}

func TestReadAll(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	writeLog(t, p, 3, nil)
	got, last, err := collect(t, p, 0, "")
	if err != nil || len(got) != 3 {
		t.Fatalf("%v %d", err, len(got))
	}
	st, _ := os.Stat(p)
	if last != st.Size() {
		t.Fatalf("next %d size %d", last, st.Size())
	}
}

func TestReadMissingIsEmpty(t *testing.T) {
	got, _, err := collect(t, filepath.Join(t.TempDir(), "none"), 0, "")
	if err != nil || len(got) != 0 {
		t.Fatal(err)
	}
}

func TestResume(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	offs, hashes := writeLog(t, p, 3, nil)
	got, _, err := collect(t, p, offs[2], hashes[1])
	if err != nil || len(got) != 1 || got[0].Seq != 3 {
		t.Fatalf("%v %v", err, got)
	}
}

func TestTornTailIgnored(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	writeLog(t, p, 2, nil)
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	_, _ = f.WriteString(`{"v":3,"seq":3,"par`)
	_ = f.Close()
	got, _, err := collect(t, p, 0, "")
	if err != nil || len(got) != 2 {
		t.Fatalf("%v %d", err, len(got))
	}
}

func TestGarbageCorrupt(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	writeLog(t, p, 1, nil)
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	_, _ = f.WriteString("not json\n")
	_ = f.Close()
	if _, _, err := collect(t, p, 0, ""); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("got %v", err)
	}
}

func TestFlippedByteTampered(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	writeLog(t, p, 3, nil)
	b, _ := os.ReadFile(p)
	lines := strings.SplitAfter(string(b), "\n")
	lines[1] = strings.Replace(lines[1], `"id":"a1"`, `"id":"a2"`, 1)
	_ = os.WriteFile(p, []byte(strings.Join(lines, "")), 0o644)
	_, _, err := collect(t, p, 0, "")
	if !errors.Is(err, ErrChain) || !strings.Contains(err.Error(), "seq 2") {
		t.Fatalf("got %v", err)
	}
}

func TestSeqGapCorrupt(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	e1 := Event{V: 3, Seq: 1, Type: "task_queued"}
	_ = Seal(&e1, "")
	e3 := Event{V: 3, Seq: 3, Type: "task_queued"}
	_ = Seal(&e3, e1.Hash)
	b1, _ := json.Marshal(e1)
	b3, _ := json.Marshal(e3)
	_ = os.WriteFile(p, []byte(string(b1)+"\n"+string(b3)+"\n"), 0o644)
	if _, _, err := collect(t, p, 0, ""); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("got %v", err)
	}
}

func TestReadHonoursContext(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	writeLog(t, p, 3, nil)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := ReadFrom(ctx, p, 0, "", 0, func(Event, int64) error { return nil }); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
}

// TestReadMemoryBounded: 50,000 events x 2 KB data (~100 MB); heap in use stays < 16 MB.
func TestReadMemoryBounded(t *testing.T) {
	if testing.Short() {
		t.Skip("large")
	}
	p := filepath.Join(t.TempDir(), "events.jsonl")
	payload, _ := json.Marshal(map[string]string{"body": strings.Repeat("x", 2048)})
	writeLog(t, p, 50000, payload)
	st, _ := os.Stat(p)
	runtime.GC()
	var maxHeap uint64
	var ms runtime.MemStats
	n := 0
	err := ReadFrom(context.Background(), p, 0, "", 0, func(e Event, _ int64) error {
		n++
		if n%500 == 0 {
			runtime.ReadMemStats(&ms)
			if ms.HeapInuse > maxHeap {
				maxHeap = ms.HeapInuse
			}
		}
		return nil
	})
	if err != nil || n != 50000 {
		t.Fatalf("%v %d", err, n)
	}
	t.Logf("log %d bytes, max HeapInuse %.2f MB", st.Size(), float64(maxHeap)/(1<<20))
	if maxHeap >= 16<<20 {
		t.Fatalf("HeapInuse %d >= 16 MB", maxHeap)
	}
}

// prevSeqAt returns the seq of the last complete line ending at or before off (0 at offset 0).
func prevSeqAt(path string, off int64) uint64 {
	b, _ := os.ReadFile(path)
	if off <= 0 || off > int64(len(b)) {
		return 0
	}
	lines := strings.Split(strings.TrimSuffix(string(b[:off]), "\n"), "\n")
	var e Event
	_ = json.Unmarshal([]byte(lines[len(lines)-1]), &e)
	return e.Seq
}

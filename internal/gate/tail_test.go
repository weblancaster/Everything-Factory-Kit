package gate

import (
	"bytes"
	"strings"
	"sync"
	"testing"
)

func TestTailUnderAtAndOverCap(t *testing.T) {
	// under the cap: everything kept, nothing dropped
	tl := NewTail(10)
	_, _ = tl.Write([]byte("abc"))
	_, _ = tl.Write([]byte("def"))
	if got := string(tl.Bytes()); got != "abcdef" || tl.Truncated() {
		t.Fatalf("under: %q truncated=%v", got, tl.Truncated())
	}
	// exactly at the cap: everything kept, still not truncated
	_, _ = tl.Write([]byte("ghij"))
	if got := string(tl.Bytes()); got != "abcdefghij" || tl.Truncated() {
		t.Fatalf("at cap: %q truncated=%v", got, tl.Truncated())
	}
	// one byte over: the oldest byte goes
	_, _ = tl.Write([]byte("k"))
	if got := string(tl.Bytes()); got != "bcdefghijk" || !tl.Truncated() {
		t.Fatalf("over: %q truncated=%v", got, tl.Truncated())
	}
}

func TestTailSingleWriteOverCap(t *testing.T) {
	tl := NewTail(4)
	if n, err := tl.Write([]byte("0123456789")); n != 10 || err != nil {
		t.Fatalf("Write = %d, %v; a writer in a MultiWriter must report the full length", n, err)
	}
	if got := string(tl.Bytes()); got != "6789" || !tl.Truncated() {
		t.Fatalf("%q truncated=%v", got, tl.Truncated())
	}
	exact := NewTail(4)
	_, _ = exact.Write([]byte("wxyz"))
	if got := string(exact.Bytes()); got != "wxyz" || exact.Truncated() {
		t.Fatalf("exact single write: %q truncated=%v", got, exact.Truncated())
	}
	for _, limit := range []int{0, -1} {
		none := NewTail(limit)
		_, _ = none.Write([]byte("x"))
		if len(none.Bytes()) != 0 || !none.Truncated() {
			t.Fatalf("limit %d keeps %q", limit, none.Bytes())
		}
	}
}

// Many small writes past the cap (the compaction path) keep exactly the last max bytes.
func TestTailManyLinesKeepsLastBytes(t *testing.T) {
	tl := NewTail(1000)
	var all bytes.Buffer
	for i := 0; i < 5000; i++ {
		line := strings.Repeat(string(rune('a'+i%26)), i%7) + "\n"
		all.WriteString(line)
		_, _ = tl.Write([]byte(line))
	}
	want := all.Bytes()[all.Len()-1000:]
	if got := tl.Bytes(); !bytes.Equal(got, want) || !tl.Truncated() {
		t.Fatalf("len %d truncated=%v", len(got), tl.Truncated())
	}
	// Bytes is a copy: writing more does not change what a caller already holds.
	held := tl.Bytes()
	_, _ = tl.Write([]byte("more"))
	if !bytes.Equal(held, want) {
		t.Fatal("Bytes aliases the live buffer")
	}
}

func TestTailEmptyAndConcurrent(t *testing.T) {
	tl := NewTail(ReceiptBytes)
	if len(tl.Bytes()) != 0 || tl.Truncated() {
		t.Fatal("new tail not empty")
	}
	var wg sync.WaitGroup
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 1000; i++ {
				_, _ = tl.Write([]byte("0123456789\n"))
			}
		}()
	}
	wg.Wait()
	if got := len(tl.Bytes()); got != 4*1000*11 || tl.Truncated() {
		t.Fatalf("len %d truncated=%v", got, tl.Truncated())
	}
}

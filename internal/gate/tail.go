package gate

import (
	"bytes"
	"sync"
)

// ReceiptBytes is how much gate output verify keeps per gate run as its receipt: the last 1 MiB.
const ReceiptBytes = 1 << 20

// Tail is an io.Writer that keeps only the last limit bytes written to it (gate output arrives
// already redacted, line by line). It is safe for concurrent writers.
type Tail struct {
	mu    sync.Mutex
	limit int
	buf   []byte
	total int64
}

// NewTail returns a Tail that keeps the last limit bytes (a negative limit keeps nothing).
func NewTail(limit int) *Tail { return &Tail{limit: max(limit, 0)} }

// Write never fails. The buffer grows to at most 2*limit before it is compacted to the last
// limit bytes, so each byte is copied O(1) times on average.
func (t *Tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.total += int64(len(p))
	if len(p) >= t.limit { // only the end of p itself can survive
		t.buf = append(t.buf[:0], p[len(p)-t.limit:]...)
		return len(p), nil
	}
	t.buf = append(t.buf, p...)
	if len(t.buf) > 2*t.limit {
		t.buf = append(t.buf[:0], t.buf[len(t.buf)-t.limit:]...)
	}
	return len(p), nil
}

// Bytes returns a copy of the kept bytes: the last limit bytes written. The cut is a byte cut, so
// it may start inside a multi-byte UTF-8 sequence; readers sanitize.
func (t *Tail) Bytes() []byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	b := t.buf
	if len(b) > t.limit {
		b = b[len(b)-t.limit:]
	}
	return bytes.Clone(b)
}

// Truncated reports whether any written byte was dropped.
func (t *Tail) Truncated() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.total > int64(t.limit)
}

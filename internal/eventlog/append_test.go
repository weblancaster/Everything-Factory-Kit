package eventlog

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func appendN(t *testing.T, p string, from, to int, prev string) string {
	t.Helper()
	for i := from; i <= to; i++ {
		e := Event{V: 3, Seq: uint64(i), Type: "task_queued"}
		if _, err := Append(context.Background(), p, &e, prev); err != nil {
			t.Fatal(err)
		}
		prev = e.Hash
	}
	return prev
}

func TestAppendVerifies(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	appendN(t, p, 1, 2, "")
	got, last, err := collect(t, p, 0, "")
	st, _ := os.Stat(p)
	if err != nil || len(got) != 2 || last != st.Size() {
		t.Fatalf("%v %d", err, len(got))
	}
}

func TestAppendTruncatesTornTail(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	prev := appendN(t, p, 1, 2, "")
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	_, _ = f.WriteString(`{"partial`)
	_ = f.Close()
	appendN(t, p, 3, 3, prev)
	b, _ := os.ReadFile(p)
	if n := strings.Count(string(b), "\n"); n != 3 || strings.Contains(string(b), "partial") {
		t.Fatalf("lines %d: %s", n, b)
	}
	if got, _, err := collect(t, p, 0, ""); err != nil || len(got) != 3 {
		t.Fatalf("%v %d", err, len(got))
	}
}

func TestAppendTornOnlyLine(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	_ = os.WriteFile(p, []byte(`{"partial`), 0o644)
	appendN(t, p, 1, 1, "")
	if got, _, err := collect(t, p, 0, ""); err != nil || len(got) != 1 {
		t.Fatalf("%v %d", err, len(got))
	}
}

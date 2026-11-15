package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func writeChain(t *testing.T, p string, n int) {
	t.Helper()
	prev := ""
	for i := 1; i <= n; i++ {
		e := eventlog.Event{V: 3, Seq: uint64(i), Type: "task_queued", Actor: eventlog.Actor{Kind: "agent", ID: "a1"}}
		if _, err := eventlog.Append(context.Background(), p, &e, prev); err != nil {
			t.Fatal(err)
		}
		prev = e.Hash
	}
}

func runVerify(p string) (int, string, string) {
	Register("verify-log", VerifyLog)
	var out, errb bytes.Buffer
	code := Run([]string{"efk", "verify-log", "--log", p}, &out, &errb)
	return code, out.String(), errb.String()
}

func TestVerifyLogOK(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	writeChain(t, p, 3)
	code, out, errs := runVerify(p)
	if code != 0 || !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"events":3`) || !strings.Contains(out, `"head":"`) {
		t.Fatalf("%d %q %q", code, out, errs)
	}
}

func TestVerifyLogTampered(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	writeChain(t, p, 3)
	b, _ := os.ReadFile(p)
	lines := strings.SplitAfter(string(b), "\n")
	lines[1] = strings.Replace(lines[1], `"id":"a1"`, `"id":"a2"`, 1)
	_ = os.WriteFile(p, []byte(strings.Join(lines, "")), 0o644)
	code, _, errs := runVerify(p)
	if code != 1 || !strings.Contains(errs, "EVENT_LOG_TAMPERED") || !strings.Contains(errs, "seq 2") {
		t.Fatalf("%d %q", code, errs)
	}
}

func TestVerifyLogCorrupt(t *testing.T) {
	p := filepath.Join(t.TempDir(), "events.jsonl")
	_ = os.WriteFile(p, []byte("nope\n"), 0o644)
	code, _, errs := runVerify(p)
	if code != 1 || !strings.Contains(errs, "EVENT_LOG_CORRUPT") {
		t.Fatalf("%d %q", code, errs)
	}
}

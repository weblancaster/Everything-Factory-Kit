package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

func factoryBlobs() eventlog.Blobs {
	return eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}
}

// receiptOf returns the receipt blob named by d, failing the test when there is none.
func receiptOf(t *testing.T, d eventlog.RunData) string {
	t.Helper()
	if d.GateLogSHA256 == "" {
		t.Fatalf("no gate receipt on %+v", d)
	}
	b, err := factoryBlobs().Get(d.GateLogSHA256)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// typedEvents counts log events whose type is one of types.
func typedEvents(t *testing.T, types ...string) int {
	t.Helper()
	n := 0
	if err := store.Open(".factory", store.Options{}).Tail(context.Background(), 0, func(e eventlog.Event) error {
		for _, ty := range types {
			if e.Type == ty {
				n++
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return n
}

// Token-shaped strings are built at run time so no secret literal sits in the source.
func fakeSK() string  { return "sk-" + strings.Repeat("Ab1x", 6) }
func fakeGHO() string { return "gho_" + strings.Repeat("Ab1x", 9) }

// AC9: a failed verify keeps the task run's gate output as a receipt on verified_fail, with every
// gate's exit code; secrets in it are redacted like worker logs.
func TestVerifyReceiptOnFail(t *testing.T) {
	sk, gho := fakeSK(), fakeGHO()
	workSetup(t, "gates:\n  commands:\n    t: \"echo MARKER-B2 >&2; echo "+sk+" "+gho+"; exit 3\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || !strings.Contains(out, `"failed":["t"]`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	d := lastData(t, "verified_fail")
	if d.ErrorCode != "GATE_FAILED" || len(d.GateCodes) != 1 || d.GateCodes["t"] != 3 || d.GateLogTruncated {
		t.Fatalf("%+v", d)
	}
	rec := receiptOf(t, d)
	if !strings.Contains(rec, "MARKER-B2") || strings.Count(rec, "[REDACTED]") != 2 || strings.Contains(rec, sk) || strings.Contains(rec, gho) ||
		strings.Contains(rec, "sk-") || strings.Contains(rec, "gho_") {
		t.Fatalf("receipt %q", rec)
	}
	// The raw event carries the receipt fields under their JSON names.
	var raw map[string]json.RawMessage
	_ = store.Open(".factory", store.Options{}).Tail(context.Background(), 0, func(e eventlog.Event) error {
		if e.Type == "verified_fail" {
			_ = json.Unmarshal(e.Data, &raw)
		}
		return nil
	})
	if string(raw["gate_codes"]) != `{"t":3}` || string(raw["gate_log_sha256"]) != `"`+d.GateLogSHA256+`"` {
		t.Fatalf("event fields: %s %s", raw["gate_codes"], raw["gate_log_sha256"])
	}
	if _, ok := raw["gate_log_truncated"]; ok {
		t.Fatal("gate_log_truncated must be omitted when nothing was cut")
	}
}

func TestVerifyReceiptOnPass(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    t: \"echo MARKER-PASS\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
	d := lastData(t, "verified_pass")
	if rec := receiptOf(t, d); !strings.Contains(rec, "== gate t\nMARKER-PASS\n") || d.GateCodes["t"] != 0 || len(d.GateCodes) != 1 {
		t.Fatalf("%+v %q", d, rec)
	}
}

// A second verify of the same tree, answered from the gate cache, still records gate_cached; its
// receipt (the cache notice) is hash-verified like any other.
func TestVerifyReceiptCachedPass(t *testing.T) {
	counter := filepath.Join(t.TempDir(), "count")
	workSetup(t, "gates:\n  cache: \"on\"\n  fingerprint: \"echo tc1\"\n  commands:\n    test: \"echo x >> "+counter+"\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "t2", Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t2", RunID: "r2"}, WorkerTokenSHA256: worker.TokenSHA("tok-2")}))
	submitted(t, "tok-2", "r2")
	if c, out, e := run(t, nil, "verify", "t2"); c != 0 || task(t, "t2").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if b, _ := os.ReadFile(counter); strings.Count(string(b), "x") != 1 {
		t.Fatalf("gate command ran %d times, want 1 (second verify cached)", strings.Count(string(b), "x"))
	}
	d := lastData(t, "verified_pass")
	if d.TaskID != "t2" || d.GateCached["test"] != "r1" {
		t.Fatalf("%+v", d)
	}
	if d.GateLogSHA256 != "" {
		if rec := receiptOf(t, d); !strings.Contains(rec, "cached (source run r1)") {
			t.Fatalf("receipt %q", rec)
		}
	}
}

// AC9: BASELINE_RED blocked carries the baseline receipt; with baseline_red: allow the baseline
// output is discarded (no blob) and the task receipt never contains it.
func TestVerifyReceiptBaseline(t *testing.T) {
	// The marker is built by the shell, so the command text (stored in the config blob) lacks it.
	gates := "  commands:\n    lint: \"test -f lintok || { echo MARKER-$(echo BASE); exit 1; }\"\n    test: \"echo task-run\"\n"
	t.Run("block", func(t *testing.T) {
		workSetup(t, "gates:\n  baseline_red: block\n"+gates)
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		if c, _, e := run(t, nil, "verify", "t1", "--base-dir", t.TempDir()); c == 0 || !strings.Contains(e, "BASELINE_RED") {
			t.Fatalf("%d %s", c, e)
		}
		d := lastData(t, "blocked")
		rec := receiptOf(t, d)
		if d.ErrorCode != "BASELINE_RED" || d.GateCodes["lint"] != 1 || d.GateCodes["test"] != 0 || !strings.Contains(rec, "MARKER-BASE") {
			t.Fatalf("%+v %q", d, rec)
		}
		if typedEvents(t, "verified_pass", "verified_fail") != 0 {
			t.Fatal("a verdict was recorded")
		}
	})
	t.Run("allow", func(t *testing.T) {
		workSetup(t, "gates:\n  baseline_red: allow\n"+gates)
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		if c, out, e := run(t, nil, "verify", "t1", "--base-dir", t.TempDir()); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
			t.Fatalf("%d %s %s", c, out, e)
		}
		d := lastData(t, "verified_pass")
		rec := receiptOf(t, d)
		if strings.Contains(rec, "MARKER-BASE") || !strings.Contains(rec, "task-run") || d.GateCodes["test"] != 0 || len(d.GateCodes) != 1 {
			t.Fatalf("%+v %q", d, rec)
		}
		ents, _ := os.ReadDir(factoryBlobs().Dir)
		for _, en := range ents {
			if b, _ := os.ReadFile(filepath.Join(factoryBlobs().Dir, en.Name())); bytes.Contains(b, []byte("MARKER-BASE")) {
				t.Fatalf("baseline output stored in blob %s", en.Name())
			}
		}
	})
}

// More than 1 MiB of output keeps the last 1 MiB and sets gate_log_truncated.
func TestVerifyReceiptTruncated(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    t: \"yes 0123456789abcdef | head -n 70000; echo LAST-LINE\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	d := lastData(t, "verified_pass")
	rec := receiptOf(t, d)
	if !d.GateLogTruncated || len(rec) != gate.ReceiptBytes || !strings.HasSuffix(rec, "0123456789abcdef\nLAST-LINE\n") || strings.Contains(rec, "== gate t") {
		t.Fatalf("truncated=%v len=%d", d.GateLogTruncated, len(rec))
	}
}

func readOnlyBlobs(t *testing.T) {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root writes into read-only dirs")
	}
	dir := factoryBlobs().Dir
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
}

// AC9: a receipt that cannot be written records no verdict (RECEIPT_WRITE_FAILED); the task stays
// submitted and a later verify, with the blobs dir writable again, records one.
func TestVerifyReceiptWriteFailureEmitsNoVerdict(t *testing.T) {
	t.Run("task run", func(t *testing.T) {
		workSetup(t, "gates:\n  commands:\n    t: \"echo MARKER-PUT; exit 3\"\n")
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		readOnlyBlobs(t)
		c, _, e := run(t, nil, "verify", "t1")
		if c == 0 || !strings.Contains(e, "RECEIPT_WRITE_FAILED") || !strings.Contains(e, "permission denied") {
			t.Fatalf("%d %s", c, e)
		}
		if n := typedEvents(t, "verified_pass", "verified_fail", "blocked"); n != 0 || task(t, "t1").Status != board.StatusSubmitted {
			t.Fatalf("%d verdicts, status %s", n, task(t, "t1").Status)
		}
		_ = os.Chmod(factoryBlobs().Dir, 0o755)
		if c, _, e := run(t, nil, "verify", "t1"); c != 0 || !strings.Contains(receiptOf(t, lastData(t, "verified_fail")), "MARKER-PUT") {
			t.Fatalf("retry: %d %s", c, e)
		}
	})
	t.Run("baseline red", func(t *testing.T) {
		workSetup(t, "gates:\n  commands:\n    lint: \"test -f lintok || { echo MARKER-PUT-BASE; exit 1; }\"\n")
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		readOnlyBlobs(t)
		c, _, e := run(t, nil, "verify", "t1", "--base-dir", t.TempDir())
		if c == 0 || !strings.Contains(e, "RECEIPT_WRITE_FAILED") {
			t.Fatalf("%d %s", c, e)
		}
		if n := typedEvents(t, "verified_pass", "verified_fail", "blocked"); n != 0 || task(t, "t1").Status != board.StatusSubmitted {
			t.Fatalf("%d verdicts, status %s", n, task(t, "t1").Status)
		}
	})
}

// A receipt write failure is transient for the daemon: logged once, never skipped, and the same
// daemon instance verifies the task on the first tick after the blobs dir is writable again.
func TestDaemonRetriesReceiptWriteFailure(t *testing.T) {
	daemonSetup(t, "AUTO")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	var logs bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &logs, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	tickWait(t, d) // produce: the worker commits and submits
	if task(t, "p.a").Status != board.StatusSubmitted {
		t.Fatalf("%+v\n%s", task(t, "p.a"), logs.String())
	}
	readOnlyBlobs(t)
	tickWait(t, d)
	tickWait(t, d)
	if n := count(&logs, "RECEIPT_WRITE_FAILED"); n != 1 {
		t.Fatalf("RECEIPT_WRITE_FAILED lines %d\n%s", n, logs.String())
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusSubmitted || d.skip["p.a"] != "" {
		t.Fatalf("%s skip=%q\n%s", tk.Status, d.skip["p.a"], logs.String())
	}
	_ = os.Chmod(factoryBlobs().Dir, 0o755)
	tickWait(t, d)
	if tk := task(t, "p.a"); tk.Status != board.StatusVerifiedPass || d.waiting["receipt:p.a"] {
		t.Fatalf("%+v waiting=%v\n%s", tk, d.waiting, logs.String())
	}
	if receiptOf(t, lastData(t, "verified_pass")) == "" {
		t.Fatal("empty receipt")
	}
}

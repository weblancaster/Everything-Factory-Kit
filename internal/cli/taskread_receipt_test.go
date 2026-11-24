package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// taskLogOut runs `efk task log` and returns its raw output and fields.
func taskLogOut(t *testing.T, args ...string) (string, map[string]json.RawMessage) {
	t.Helper()
	c, out, e := run(t, nil, append([]string{"task", "log"}, args...)...)
	if c != 0 {
		t.Fatalf("task log %v: %d %s", args, c, e)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal([]byte(out), &m); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	return out, m
}

func jsonString(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatalf("not a string: %s", raw)
	}
	return s
}

// AC10: `efk task log` shows the run's gate receipt; a run without one has gate_log null; a
// tampered blob gives gate_log null plus gate_log_error.
func TestTaskLogShowsGateReceipt(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    t: \"echo MARKER-B2 >&2; exit 3\"\n")
	Register("task", TaskAdd(effect.NewRegistry()))
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	sha := lastData(t, "verified_fail").GateLogSHA256
	out, m := taskLogOut(t, "t1")
	if !strings.Contains(jsonString(t, m["gate_log"]), "MARKER-B2") || jsonString(t, m["gate_log_sha256"]) != sha ||
		string(m["gate_codes"]) != `{"t":3}` || string(m["gate_log_truncated"]) != "false" || string(m["gate_log_display_truncated"]) != "false" {
		t.Fatalf("%s", out)
	}
	if _, ok := m["gate_log_error"]; ok {
		t.Fatalf("unexpected gate_log_error: %s", out)
	}
	// task show: the run carries its verdict's error code and receipt fields.
	c, sout, e := run(t, nil, "task", "show", "t1")
	if c != 0 {
		t.Fatal(e)
	}
	var sh struct{ Runs []map[string]json.RawMessage }
	_ = json.Unmarshal([]byte(sout), &sh)
	if len(sh.Runs) != 1 || string(sh.Runs[0]["error_code"]) != `"GATE_FAILED"` || jsonString(t, sh.Runs[0]["gate_log_sha256"]) != sha ||
		string(sh.Runs[0]["gate_codes"]) != `{"t":3}` {
		t.Fatalf("%s", sout)
	}
	if _, ok := sh.Runs[0]["gate_log_truncated"]; ok {
		t.Fatalf("gate_log_truncated must be absent when false: %s", sout)
	}
	// The next run has no verdict yet: no receipt, gate_log null.
	if c, _, e := run(t, nil, "requeue", "t1"); c != 0 {
		t.Fatal(e)
	}
	seedReclaim(t, "tok-2")
	out, m = taskLogOut(t, "t1")
	if string(m["run_id"]) != `"r2"` || string(m["gate_log"]) != "null" || string(m["gate_log_sha256"]) != "null" || string(m["gate_codes"]) != "null" {
		t.Fatalf("%s", out)
	}
	if _, ok := m["gate_log_error"]; ok {
		t.Fatalf("no receipt is not an error: %s", out)
	}
	// Tamper with the receipt blob (stored read-only): the log refuses to show it.
	p := filepath.Join(factoryBlobs().Dir, sha)
	if err := os.Chmod(p, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("== gate t\nall good\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out, m = taskLogOut(t, "t1", "--run", "r1")
	if string(m["gate_log"]) != "null" || !strings.Contains(jsonString(t, m["gate_log_error"]), "does not match hash") ||
		strings.Contains(out, "all good") {
		t.Fatalf("%s", out)
	}
}

// AC10: both truncation flags. The receipt was cut at capture (gate_log_truncated) and the
// 256 KiB display cut applies (gate_log_display_truncated).
func TestTaskLogGateLogTruncationFlags(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    t: \"yes 0123456789abcdef | head -n 70000; echo LAST-LINE\"\n")
	Register("task", TaskAdd(effect.NewRegistry()))
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	out, m := taskLogOut(t, "t1")
	gl := jsonString(t, m["gate_log"])
	if string(m["gate_log_truncated"]) != "true" || string(m["gate_log_display_truncated"]) != "true" || len(gl) != MaxTaskLogBytes ||
		!strings.HasSuffix(gl, "LAST-LINE\n") {
		t.Fatalf("len %d: %.300s", len(gl), out)
	}
}

// A receipt that starts inside a multi-byte character (a byte cut) is shown as valid UTF-8.
func TestTaskLogGateLogValidUTF8(t *testing.T) {
	workSetup(t, "")
	Register("task", TaskAdd(effect.NewRegistry()))
	h := badUTF8Receipt(t, "p.a", "r1")
	out, m := taskLogOut(t, "p.a")
	gl := jsonString(t, m["gate_log"])
	if !utf8.ValidString(out) || !utf8.ValidString(gl) || !strings.HasPrefix(gl, "\uFFFD") || !strings.Contains(gl, "é tail\n") || jsonString(t, m["gate_log_sha256"]) != h {
		t.Fatalf("%q", gl)
	}
}

// badUTF8Receipt records run r of task id as verified_fail (GATE_FAILED) with a receipt whose first
// bytes are the tail of a multi-byte rune, and returns the receipt's sha256.
func badUTF8Receipt(t *testing.T, id, r string) string {
	t.Helper()
	h, err := factoryBlobs().Put([]byte("\xa9\xa9 cut rune\n== gate t\né tail\n"))
	if err != nil {
		t.Fatal(err)
	}
	ref := eventlog.TaskRef{TaskID: id, RunID: r}
	emitT(t,
		em("task_queued", eventlog.TaskRef{TaskID: id, Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: ref}),
		em("submitted", eventlog.RunData{TaskRef: ref}),
		em("verified_fail", eventlog.RunData{TaskRef: ref, ErrorCode: "GATE_FAILED", GateStatus: "fail", MaxAttempts: 5,
			GateLogSHA256: h, GateCodes: map[string]int{"t": 1}}),
	)
	return h
}

package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// A worker that prints a private key whose armor lines are in lower case (five dashes, begin, rsa
// private key, five dashes), then ends. The log writer used to write the key to worker.log whole, and
// `efk task log` prints that file as it is. These tests take worker.log from worker.Run, as the
// daemon writes it, and follow it into the next attempt's capsule: the file holds no line of the
// key, and the capsule quotes the lines the worker printed after it.
//
// The key is synthetic. Its armor lines are built from halves, so that no whole armor line sits in
// this file; every body line starts with SYNTHETICCASE.

// caseWorkerLog is the worker.log that worker.Run writes for a worker that prints text and ends.
func caseWorkerLog(t *testing.T, text string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("posix process groups")
	}
	f := filepath.Join(t.TempDir(), "out.txt")
	if err := os.WriteFile(f, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	var log bytes.Buffer
	if _, err := worker.Run(context.Background(), worker.Spec{Argv: []string{"cat", f}, Log: &log, Timeout: 10 * time.Second}); err != nil {
		t.Fatal(err)
	}
	return log.String()
}

// caseKeyOutput is what the worker prints: a lower-case key between two lines of build output.
func caseKeyOutput() string {
	b, e := "-----be"+"gin rsa private key-----", "-----en"+"d rsa private key-----"
	body := strings.Repeat("SYNTHETICCASE0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQR\n", 3)
	return "building\n" + b + "\n" + body + e + "\nbuild failed\n"
}

// The five lines of the key are [REDACTED] in worker.log, so the tail the capsule quotes is the log
// as written: nothing of the key, and the line after it. It is not the end of the quote, which a
// BEGIN line left in the log beside a blanked END line would turn into a key with no end.
const caseQuoted = "building\n[REDACTED]\n[REDACTED]\n[REDACTED]\n[REDACTED]\n[REDACTED]\nbuild failed\n"

func TestPriorLogOfAWorkerLogWithALowerCaseKey(t *testing.T) {
	log := caseWorkerLog(t, caseKeyOutput())
	if n := strings.Count(log, "SYNTHETICCASE"); n != 0 || strings.Contains(log, "-----") {
		t.Fatalf("%d key body lines, or an armor line, in worker.log:\n%s", n, strings.ReplaceAll(log, "-----", "~~~~~"))
	}
	if got := priorLog(factoryWithLog(t, log), "r1"); got != caseQuoted {
		t.Errorf("priorLog: %q, want %q", got, caseQuoted)
	}
}

// The same log through a real claim.
func TestRetryCapsuleOfAWorkerLogWithALowerCaseKey(t *testing.T) {
	log := caseWorkerLog(t, caseKeyOutput())
	priorSetup(t, "", "gates:\n  commands:\n    t: \"true\"\n")
	noResultRun(t, "r1", []byte(log))
	_, capsule := claimRun(t, "engineer")
	m := logBlockRe.FindStringSubmatch(capsule)
	if want := strings.TrimSuffix(caseQuoted, "\n"); m == nil || m[2] != want {
		t.Fatalf("worker-log block %.300q, want %q in:\n%.600s", m, want, capsule)
	}
	if n := strings.Count(capsule, "SYNTHETICCASE"); n != 0 || strings.Contains(capsule, "-----be"+"gin") || strings.Contains(capsule, "-----en"+"d") {
		t.Errorf("%d key body lines, or an armor line, in the capsule", n)
	}
}

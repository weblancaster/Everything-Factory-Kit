package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// factoryWithLog writes log as runs/r1/worker.log under a fresh factory dir and returns the dir.
func factoryWithLog(t *testing.T, log string) string {
	t.Helper()
	dir := t.TempDir()
	run := filepath.Join(dir, "runs", "r1")
	if err := os.MkdirAll(run, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(run, "worker.log"), []byte(log), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

// A key whose BEGIN line lies before the read window and whose body runs to the end of the log
// leaves no BEGIN or END in the window, yet none of its body reaches the quoted tail. The BEGIN
// line is built from halves so that no whole armor line sits in this file.
func TestPriorLogDropsKeyBodyBeyondReadWindow(t *testing.T) {
	begin := "-----BE" + "GIN OPENSSH PRIVATE KEY-----\n"
	body := strings.Repeat("SENSITIVEKEYBODY0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\n", 2000)
	if len(body) <= priorLogRead {
		t.Fatalf("fixture too short: %d", len(body))
	}
	got := priorLog(factoryWithLog(t, "building\n"+begin+body), "r1")
	if want := worker.OmittedMarker + "\n[REDACTED PRIVATE KEY]\n"; got != want {
		t.Fatalf("%d bytes, %.120q, want %q", len(got), got, want)
	}
}

// The same log through a real claim: the retry capsule quotes the marker line and the redacted
// line, and none of the key.
func TestRetryCapsuleDropsKeyBodyBeyondReadWindow(t *testing.T) {
	priorSetup(t, "", "gates:\n  commands:\n    t: \"true\"\n")
	begin := "-----BE" + "GIN OPENSSH PRIVATE KEY-----\n"
	noResultRun(t, "r1", []byte("building\n"+begin+strings.Repeat("SENSITIVEKEYBODY0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\n", 2000)))
	_, c := claimRun(t, "engineer")
	m := logBlockRe.FindStringSubmatch(c)
	if m == nil || m[2] != "[earlier output omitted]\n[REDACTED PRIVATE KEY]" || strings.Contains(c, "SENSITIVEKEYBODY") {
		t.Fatalf("worker-log block %.200q in:\n%.600s", m, c)
	}
}

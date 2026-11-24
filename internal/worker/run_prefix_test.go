package worker

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Spec.Prefix goes in front of the command's argv (shell or argv form); exit codes come through.
func TestRunPrependsPrefix(t *testing.T) {
	skipWindows(t)
	dir := t.TempDir()
	rec := filepath.Join(dir, "argv")
	wrap := filepath.Join(dir, "wrap")
	// A stand-in for bwrap: records its argv, then runs what follows "--".
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + rec + "\nwhile [ $# -gt 0 ]; do a=$1; shift; [ \"$a\" = -- ] && break; done\nexec \"$@\"\n"
	if err := os.WriteFile(wrap, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	var log strings.Builder
	res, err := Run(t.Context(), Spec{Prefix: []string{wrap, "--flag", "--"}, Shell: "echo inside", Log: &log, Timeout: 10 * time.Second})
	if err != nil || res.Code != 0 || log.String() != "inside\n" {
		t.Fatalf("%v %+v %q", err, res, log.String())
	}
	b, _ := os.ReadFile(rec)
	if string(b) != "--flag\n--\n/bin/sh\n-c\necho inside\n" {
		t.Fatalf("argv %q", b)
	}
	res, err = Run(t.Context(), Spec{Prefix: []string{wrap, "--"}, Argv: []string{"/bin/sh", "-c", "exit 4"}, Timeout: 10 * time.Second})
	if err != nil || res.Code != 4 {
		t.Fatalf("%v %+v", err, res)
	}
}

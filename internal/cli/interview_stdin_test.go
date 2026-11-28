package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// withStdin points os.Stdin at a file holding s for the rest of the test.
func withStdin(t *testing.T, s string) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "stdin")
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdin
	os.Stdin = f
	t.Cleanup(func() { os.Stdin = old; _ = f.Close() })
}

func TestInterviewAnswerStdin(t *testing.T) {
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	Register("interview", sdlcInterview())
	if c, _, e := run(t, nil, "interview", "start"); c != 0 {
		t.Fatal(e)
	}
	withStdin(t, "-- leading dashes\nsecond goal\n")
	if c, _, e := run(t, nil, "interview", "answer", "goals", "--stdin"); c != 0 {
		t.Fatal(e)
	}
	_, out, _ := run(t, nil, "interview", "show")
	var shown struct{ Answers map[string]string }
	if err := json.Unmarshal([]byte(out), &shown); err != nil {
		t.Fatal(err, out)
	}
	if got := shown.Answers["goals"]; got != "-- leading dashes\nsecond goal" {
		t.Fatalf("goals = %q", got)
	}
	if c, _, e := run(t, nil, "interview", "answer", "goals", "x", "--stdin"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatal("text and --stdin together must be USAGE", e)
	}
	withStdin(t, strings.Repeat("a", 64<<10+1))
	if c, _, e := run(t, nil, "interview", "answer", "goals", "--stdin"); c == 0 || !strings.Contains(e, "INTERVIEW_ANSWER_INVALID") {
		t.Fatal("over 64 KB must be refused", e)
	}
}

package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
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

// The desktop wizard sends every answer as `answer <id> --stdin`, so a packs answer arrives with its
// trailing newline, surrounding blanks, one value per line, repeats and case variants. Every
// spelling gets the same verdict: a refused answer leaves state.json byte-identical and says why in
// the JSON error; an accepted one is stored as the packs question spells the pack, once.
func TestInterviewAnswerPacksStdin(t *testing.T) {
	const notInstalled = "installed: sdlc"
	for _, c := range []struct {
		name   string
		in     string
		stored string // the packs answer after an accepted input
		code   string // error_code of a refused one, with part of its message
		msg    string
	}{
		{"trailing newline", "sdlc\n", "sdlc", "", ""},
		{"surrounding blanks", "\n  sdlc \t\n\n", "sdlc", "", ""},
		{"case variant", "SDLC\n", "sdlc", "", ""},
		{"repeat and case variant on one line", " SDLC, sdlc \n", "sdlc", "", ""},
		{"lines with repeats and case variants", "SDLC\nSdlc\nsdlc\n", "sdlc", "", ""},
		{"bullets", "- sdlc\n- SDLC\n", "sdlc", "", ""},
		{"not installed", "marketing\n", "", "PACK_NOT_AVAILABLE", "packs: marketing is not installed (planned for M10); " + notInstalled},
		{"installed and not installed, lines", "sdlc\nmarketing\n", "", "PACK_NOT_AVAILABLE", "packs: marketing is not installed (planned for M10); " + notInstalled},
		{"installed and not installed, one line", " sdlc, Marketing \n", "", "PACK_NOT_AVAILABLE", "packs: marketing is not installed (planned for M10); " + notInstalled},
		{"not installed, repeated", "Marketing\nmarketing\n", "", "PACK_NOT_AVAILABLE", "packs: marketing is not installed (planned for M10); " + notInstalled},
		{"installed variant then not installed", "SDLC\nTRADING\n", "", "PACK_NOT_AVAILABLE", "packs: trading is not installed (planned for M8); " + notInstalled},
		{"blank", "\n  \n", "", "INTERVIEW_ANSWER_INVALID", "packs needs an answer"},
		{"unknown pack", "sdlc\ncrypto\n", "", "INTERVIEW_ANSWER_INVALID", `packs: "crypto" is not one of`},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Chdir(t.TempDir())
			clearHarnessEnv(t)
			Register("interview", sdlcInterview())
			if code, _, e := run(t, nil, "interview", "start"); code != 0 {
				t.Fatal(e)
			}
			before := must(os.ReadFile(".factory/interview/state.json"))
			withStdin(t, c.in)
			code, out, e := run(t, nil, "interview", "answer", "packs", "--stdin", "--dir", ".factory")
			if c.code == "" {
				if got := ivAnswers(t)["packs"]; code != 0 || got != c.stored {
					t.Fatalf("exit %d, stored %q, want %q: %s", code, got, c.stored, e)
				}
				if o := ivNext(t, out); o.Question == nil || o.Question.ID != "goals" {
					t.Fatalf("next after an accepted answer: %s", out)
				}
				return
			}
			ie := ivErr(t, e)
			if code != 1 || ie.Code != c.code || !strings.Contains(ie.Message, c.msg) || ie.Remediation == "" || ie.Remediation != efkerr.New(c.code, "").Remediation {
				t.Fatalf("exit %d: %s", code, e)
			}
			if after := must(os.ReadFile(".factory/interview/state.json")); !bytes.Equal(after, before) {
				t.Fatalf("a refused answer changed state.json:\n%s\n---\n%s", before, after)
			}
			if _, out, _ := run(t, nil, "interview", "next"); ivNext(t, out).Question.ID != "packs" {
				t.Fatalf("a refused answer advanced the interview: %s", out)
			}
		})
	}
}

package cli

// Rules of the PR body's contract (the plan's Contract, W4) that the plan's own tests leave
// unpinned: each cap holds to the byte, What, Why and the worker lists are redacted, the summary is
// trimmed, Not tested comes before Risks, capBytes keeps a string of exactly max bytes whole, and
// the Verification table reads every record of the verified_pass event. Each test fails when the
// line it guards is changed; the PR description names the line for each.

import (
	"fmt"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// prBodyTestToken has a GitHub token's shape, so worker.Redact removes it. It is built at run time:
// no secret-shaped literal sits in the source.
var prBodyTestToken = "ghp_" + strings.Repeat("a", 36)

// sectionBetween is the text after a and before the next b.
func sectionBetween(t *testing.T, s, a, b string) string {
	t.Helper()
	i := strings.Index(s, a)
	if i < 0 {
		t.Fatalf("no %q in %q", a, s)
	}
	s = s[i+len(a):]
	j := strings.Index(s, b)
	if j < 0 {
		t.Fatalf("no %q after %q in %q", b, a, s)
	}
	return s[:j]
}

// Every cap holds exactly: What 30 000 bytes, Why 8 000, 300 bytes per list item, 10 items per
// list, 30 table rows, 100 bytes in a gate cell. Each cut ends in the ellipsis.
func TestPRBodyCapsAreExact(t *testing.T) {
	body := prBody(prBodyInput{Summary: strings.Repeat("s", 100000), Why: strings.Repeat("w", 100000), TaskID: "t1", SHA: "abc"})
	if what := sectionBetween(t, body, "## What\n\n", "\n\n## Why\n\n"); len(what) != 30000 || !strings.HasSuffix(what, "s…") {
		t.Errorf("What is %d bytes, want 30000 ending in …", len(what))
	}
	if why := sectionBetween(t, body, "## Why\n\n", "\n\n---\nOpened by EFK"); len(why) != 8000 || !strings.HasSuffix(why, "w…") {
		t.Errorf("Why is %d bytes, want 8000 ending in …", len(why))
	}

	items := []string{strings.Repeat("a", 1000)}
	for i := 1; i < 12; i++ {
		items = append(items, fmt.Sprintf("i%d", i))
	}
	body = prBody(prBodyInput{Summary: "s", Why: "w", TaskID: "t1", SHA: "abc", Risks: items})
	lines := strings.Split(sectionBetween(t, body, "## Risks\n\nReported by the worker, not checked by EFK:\n\n", "\n\n---\n"), "\n")
	if len(lines) != 11 || lines[10] != "- …and 2 more in result.json" {
		t.Errorf("want 10 items then the overflow line, got %d lines: %q", len(lines), lines)
	}
	if want := "- `" + strings.Repeat("a", 297) + "…`"; lines[0] != want {
		t.Errorf("item = %d bytes, want 300 inside the code span", len(lines[0]))
	}

	d := &eventlog.RunData{GateCodes: map[string]int{}}
	for i := 0; i < 31; i++ {
		n := fmt.Sprintf("g%02d", i)
		d.GateNames = append(d.GateNames, n)
		d.GateCodes[n] = 0
	}
	d.GateNames = append(d.GateNames, "z"+strings.Repeat("x", 300))
	d.GateCodes["z"+strings.Repeat("x", 300)] = 0
	got := verificationSection(d, "abc", "t1")
	if !strings.HasSuffix(got, "\n\n…and 2 more gates (efk task show t1).") || strings.Count(got, "\n| `") != 30 {
		t.Errorf("want 30 rows then the overflow line: %q", got[len(got)-120:])
	}
	d = &eventlog.RunData{GateNames: []string{strings.Repeat("x", 300)}, GateCodes: map[string]int{strings.Repeat("x", 300): 0}}
	if want := "\n| `" + strings.Repeat("x", 97) + "…` | passed | — |"; !strings.HasSuffix(verificationSection(d, "abc", "t1"), want) {
		t.Errorf("gate cell not cut to 100 bytes: %q", verificationSection(d, "abc", "t1"))
	}
}

// What, Why and both worker lists are redacted.
func TestPRBodyRedactsWhatWhyAndLists(t *testing.T) {
	got := prBody(prBodyInput{Summary: "key " + prBodyTestToken, Why: "why " + prBodyTestToken, TaskID: "t1", SHA: "abc",
		NotTested: []string{prBodyTestToken}, Risks: []string{"r " + prBodyTestToken}})
	if strings.Contains(got, prBodyTestToken) || strings.Count(got, "[REDACTED]") != 4 {
		t.Fatalf("%q", got)
	}
}

// The summary is trimmed, as the old body did.
func TestPRBodySummaryIsTrimmed(t *testing.T) {
	got := prBody(prBodyInput{Summary: " \n Did X \n\n", Why: "w", TaskID: "t1", SHA: "abc"})
	if want := "## What\n\nDid X\n\n## Why\n\nw\n\n---\nOpened by EFK for task t1 (verified abc)."; got != want {
		t.Fatalf("%q", got)
	}
}

// Not tested comes before Risks.
func TestPRBodyNotTestedComesBeforeRisks(t *testing.T) {
	got := prBody(prBodyInput{Summary: "s", Why: "w", TaskID: "t1", SHA: "abc", NotTested: []string{"a"}, Risks: []string{"b"}})
	if i, j := strings.Index(got, "## Not tested"), strings.Index(got, "## Risks"); i < 0 || j < 0 || i > j {
		t.Fatalf("%q", got)
	}
}

// capBytes keeps a string of exactly max bytes whole and leaves room for the ellipsis.
func TestCapBytesKeepsExactlyMaxBytes(t *testing.T) {
	if got := capBytes("abcde", 5); got != "abcde" {
		t.Errorf("a string at the cap is cut: %q", got)
	}
	if got := capBytes("abcdef", 5); got != "ab…" {
		t.Errorf("capBytes(abcdef, 5) = %q, want %q (5 bytes)", got, "ab…")
	}
}

// U+FFFD is replaced like a control character; a cached run id is plain text.
func TestPlainItemReplacesFFFDAndCachedRunIDIsOneLine(t *testing.T) {
	if got := plainItem("a\uFFFDb", 100); got != "a b" {
		t.Errorf("%q", got)
	}
	d := &eventlog.RunData{GateCached: map[string]string{"c": "r`1\n2"}}
	if got := verificationSection(d, "abc", "t1"); !strings.Contains(got, "| passed (cached result for this tree, run r'1 2) |") {
		t.Errorf("%q", got)
	}
}

// Rows come from every record, and an unknown skip reason reads plain "skipped".
func TestVerificationRowsComeFromEveryRecord(t *testing.T) {
	d := &eventlog.RunData{GateSkipped: map[string]string{"x": "other"}, GateCached: map[string]string{"c": "r1"}}
	want := "## Verification\n\nVerification recorded by EFK for abc:\n\n| Gate | Result | Duration |\n| --- | --- | --- |" +
		"\n| `c` | passed (cached result for this tree, run r1) | — |\n| `x` | skipped | — |"
	if got := verificationSection(d, "abc", "t1"); got != want {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}
}

package worker

import (
	"os"
	"strings"
	"testing"
)

// docs/reference.md says what the worker.log writer does with an armor block, in the `next` row,
// and the `task log` row says the file it prints was redacted when it was written. The tests of
// pump_case_test.go pin the behaviour; this pins the words, among them that the markers are read
// in any letter case.
func TestReferenceDocumentsHowWorkerLogReplacesArmorBlocks(t *testing.T) {
	b, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	row := func(prefix string) string {
		t.Helper()
		var rows []string
		for _, l := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(l, prefix) {
				rows = append(rows, l)
			}
		}
		if len(rows) != 1 {
			t.Fatalf("docs/reference.md has %d rows starting %q, want 1", len(rows), prefix)
		}
		return rows[0]
	}
	next, taskLog := row("| `next --role R"), row("| `task show <task>")
	for _, want := range []string{
		"go to `runs/<run>/worker.log` one line at a time with the known secret shapes replaced by `[REDACTED]`",
		"an armor block is replaced line by line",
		"from the line that holds a `-----BE" + "GIN` marker through the line that holds the next `-----EN" + "D` marker",
		"each line is written as `[REDACTED]`",
		"whatever the label (a certificate or a public key block as well as a private key)",
		"whatever the letter case of the words BEGIN and END (`-----be" + "gin` and `-----Be" + "gin` count)",
		"On a BEGIN line that starts outside a block the text before the marker stays; a line that starts inside a block is replaced whole",
		"A line with several markers is read in the order they stand (the last one says whether a block is open after it)",
		"an END with no block open changes nothing",
		"a BEGIN with no END blanks the rest of the log",
	} {
		if !strings.Contains(next, want) {
			t.Errorf("the next row lacks %q", want)
		}
	}
	if want := "(redacted as it was written: see `next`)"; !strings.Contains(taskLog, want) {
		t.Errorf("the task log row lacks %q", want)
	}
}

package cli

import (
	"os"
	"strings"
	"testing"
)

// docs/reference.md's release row says which armor lines the PR body strips and how it reads armor
// lines that share a line. TestPRBodyStripsKeyBlocksInEverySpelling and TestPRBodyStripsGluedPrivateKeys
// pin the behaviour; this pins the words.
func TestReleaseRowDocumentsKeySpellingsAndGluedArmorLines(t *testing.T) {
	b, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	var rows []string
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "| `release <task>") {
			rows = append(rows, l)
		}
	}
	if len(rows) != 1 {
		t.Fatalf("docs/reference.md has %d release rows, want 1", len(rows))
	}
	for _, want := range []string{
		"PGP 2.x says `SECRET` for `PRIVATE`",
		"in any letter case, with runs of spaces between their words",
		"armor lines that share a line are read in the order they stand",
		"an END run into the next key's BEGIN ends the first key and strips the second",
		"two keys that start on one line share that line's marker",
	} {
		if !strings.Contains(rows[0], want) {
			t.Errorf("the release row lacks %q", want)
		}
	}
}

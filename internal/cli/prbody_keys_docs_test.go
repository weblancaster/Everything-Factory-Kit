package cli

import (
	"os"
	"strings"
	"testing"
)

// docs/reference.md's release row says what the body does with a private key. The qualifier it had
// ("known secret shapes redacted one line at a time (the lines of a multi-line private key after
// its BEGIN line are not)") is gone.
func TestReleaseRowDocumentsPrivateKeyStripping(t *testing.T) {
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
	for _, gone := range []string{"are not)", "one line at a time (the lines of a multi-line private key"} {
		if strings.Contains(rows[0], gone) {
			t.Errorf("the release row still says %q", gone)
		}
	}
	for _, want := range []string{"private-key block", "`[REDACTED PRIVATE KEY]`"} {
		if !strings.Contains(rows[0], want) {
			t.Errorf("the release row lacks %q", want)
		}
	}
}

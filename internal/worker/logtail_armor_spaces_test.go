package worker

import (
	"strings"
	"testing"
)

// The words of a key's armor line may be separated by runs of spaces, and spaces may come before
// the closing dashes: no tool writes them, but a log that a tool or a model rewrote might, and a
// key that stays in the tail because of its spacing reaches the next worker whole. Each label
// below has a run where the armor line has exactly one space (PRIVATE or SECRET and KEY, KEY and
// BLOCK, the end of the label and the dashes), alone or all at once, in upper and in lower case.
// The labels with a run right after BEGIN or END, or between the words before PRIVATE, pin what
// the label prefix class already took. Every shape a block has with single spaces (complete, no
// END, no BEGIN, flattened onto one line) is stripped just the same.
func TestLogTailArmorLabelSpaces(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]\n"
	om := OmittedMarker + "\n"
	body := strings.Repeat(pgpLine, 3)
	for _, sp := range []struct {
		name string
		f    func(string) string
	}{
		{"upper case", strings.ToUpper},
		{"lower case", strings.ToLower},
	} {
		for _, label := range []string{
			"PGP PRIVATE KEY  BLOCK", // a run between KEY and BLOCK
			"PGP SECRET KEY   BLOCK",
			"PGP PRIVATE  KEY BLOCK", // a run between PRIVATE or SECRET and KEY
			"PGP SECRET   KEY BLOCK",
			"RSA PRIVATE  KEY",
			"PRIVATE   KEY",
			"PGP PRIVATE KEY BLOCK ", // a run before the closing dashes
			"RSA PRIVATE KEY  ",
			" PGP SECRET KEY BLOCK", // a run right after BEGIN or END
			"   RSA PRIVATE KEY",
			"PGP  SECRET KEY BLOCK", // a run between the words before PRIVATE or SECRET
			"PGP   PRIVATE KEY BLOCK",
			"PGP  PRIVATE   KEY    BLOCK  ", // all of them
			"PGP  SECRET   KEY    BLOCK  ",
			"  PGP  SECRET   KEY    BLOCK  ",
		} {
			b, e := spelled(sp.f, true, label), spelled(sp.f, false, label)
			for _, c := range []struct {
				shape, in string
				cut       bool
				want      string
			}{
				{"complete", "before\n" + b + "\n\n" + body + e + "\nafter\n", false, "before\n" + key + "after\n"},
				{"BEGIN without END", "x\n" + b + "\n\n" + body, false, "x\n" + key},
				{"END without BEGIN", "ial line\n" + body + e + "\nafter\n", true, om + key + "after\n"},
				{"flattened onto one line", "a\n{\"k\":\"" + b + "\\nSYNTHETICPGPKEYBODY\\n" + e + "\\n\"}\nafter\n", false, "a\n" + key + "after\n"},
			} {
				got := LogTail(c.in, c.cut, 16<<10)
				if got != c.want {
					t.Errorf("%s, %q, %s: got %.200q, want %.200q", sp.name, label, c.shape, got, c.want)
				}
				if left := keyLeft(got); len(left) > 0 {
					t.Errorf("%s, %q, %s: survives in the tail: %q", sp.name, label, c.shape, left)
				}
			}
		}
	}
}

package worker

import (
	"fmt"
	"strings"
	"testing"
)

// Two armor lines can stand on one line: a log formatter that joins lines, a JSON log that
// flattens a pair of pasted keys, a one-line key with another BEGIN after it. stripPrivateKeys
// used to take the state after a line from "it has an END", so a line holding an END and then a
// BEGIN left it outside a block, and the second key's body and END line stayed in the text
// (QA551-1). The state after a line is now the kind of the LAST armor line on it, and a text
// whose first armor line is an END opens inside a block, as one whose first armor line is a lone
// END line always did.
//
// The marker rule these tests pin: a line is replaced as a whole and writes one marker when a
// block starts on it (a BEGIN on a line outside any block, or a BEGIN after the first END on a
// line inside one). A text that opens inside a block writes one marker first. The other lines
// inside a block write nothing. Two keys that start on one line share that line's marker.
//
// The keys are synthetic: no line of them is real key text. The armor lines come from armor and
// pgpArmor (built from halves, so no whole armor line sits in this file), and a body line opens
// with SYNTHETICGLUED and the key's name.

// gluedBody is n body lines of the synthetic key called name.
func gluedBody(name string, n int) string {
	var sb strings.Builder
	for i := 0; i < n; i++ {
		fmt.Fprintf(&sb, "SYNTHETICGLUED%s%02d0123456789abcdefghijklmnopqrstuvwxyzABCDEF\n", name, i)
	}
	return sb.String()
}

// The synthetic PGP parts the glued tests use besides gluedBody: the armor headers with the blank
// line that ends them, and a checksum line.
const (
	gluedPGPHead = "Comment: synthetic glued key\n\n"
	gluedPGPSum  = "=Gl1D\n"
)

// gluedLeft lists what of the synthetic keys survives in got, with a count: body lines, armor
// headers, a checksum line, an armor line (its dashes) and a BEGIN line that only Redact reached.
func gluedLeft(got string) []string {
	var left []string
	for _, s := range []string{"SYNTHETICGLUED", "Comment: synthetic glued", "=Gl1D", "-----", "[REDACTED]"} {
		if n := strings.Count(got, s); n > 0 {
			left = append(left, fmt.Sprintf("%s x%d", s, n))
		}
	}
	return left
}

// gluedShow is s with its dashes turned into tildes, for a failure message.
func gluedShow(s string) string { return strings.ReplaceAll(s, "-----", "~~~~~") }

// gluedPEM is a whole synthetic key with no newline after its END line, so that two of them put
// side by side (a plus between them) leave one END armor line run into the next BEGIN armor line.
func gluedPEM(begin, end, body string) string { return begin + "\n" + body + end }

// Whichever two keys are glued, whichever way the text opens, nothing of the second key is left.
func TestLogTailGluedArmorLines(t *testing.T) {
	m, om := "[REDACTED PRIVATE KEY]\n", OmittedMarker+"\n"
	b1, e1 := armor(true, "RSA "), armor(false, "RSA ")
	b2, e2 := armor(true, "EC "), armor(false, "EC ")
	b3, e3 := armor(true, "OPENSSH "), armor(false, "OPENSSH ")
	pb, pe := pgpArmor(true, "PRIVATE"), pgpArmor(false, "PRIVATE")
	one, two, three := gluedBody("ONE", 3), gluedBody("TWO", 3), gluedBody("THREE", 3)
	k1, k2, k3 := gluedPEM(b1, e1, one), gluedPEM(b2, e2, two), gluedPEM(b3, e3, three)
	pgp := func(body string) string { return gluedPEM(pb, pe, gluedPGPHead+body+gluedPGPSum) }
	for _, c := range []struct {
		name, in string
		cut      bool
		want     string
	}{
		// A whole log, read from its start.
		{"END then BEGIN on one line", "before\n" + k1 + k2 + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"END, text, BEGIN on one line", "before\n" + k1 + " then " + k2 + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"PGP END then PGP BEGIN", "before\n" + pgp(one) + pgp(two) + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"PEM END then PGP BEGIN", k1 + pgp(two) + "\nafter\n", false, m + m + "after\n"},
		{"PGP END then PEM BEGIN", pgp(one) + k2 + "\nafter\n", false, m + m + "after\n"},
		{"three keys, each END run into the next BEGIN", "before\n" + k1 + k2 + k3 + "\nafter\n", false, "before\n" + m + m + m + "after\n"},
		{"END, BEGIN, END, BEGIN on one line: that line writes one marker", "before\n" + k1 + b2 + e2 + k3 + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"END, then a key that ends on the same line", "before\n" + k1 + b2 + e2 + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"END and BEGIN sharing their five dashes", "before\n" + b1 + "\n" + one + strings.TrimSuffix(e1, "-----") + k2 + "\nafter\n", false, "before\n" + m + m + "after\n"},
		{"a one-line key whose BEGIN and END share their dashes, then a BEGIN", "a\n" + strings.TrimSuffix(b1, "-----") + e1 + k2 + "\nafter\n", false, "a\n" + m + "after\n"},
		{"a stray END run into a BEGIN, after a whole key", "x\n" + k1 + "\nbetween\n" + e2 + k3 + "\nafter\n", false, "x\n" + m + "between\n" + m + "after\n"},
		{"a one-line key, then a BEGIN", "a\n" + b1 + "MIIEvQ" + e1 + k2 + "\nafter\n", false, "a\n" + m + "after\n"},
		{"two one-line keys on one line", "a\n" + b1 + "MIIEvQ" + e1 + b2 + "MIIEvR" + e2 + "\nafter\n", false, "a\n" + m + "after\n"},
		{"a JSON line that flattens two keys", "a\n" + `{"a":"` + b1 + `\nMIIEvQ\n` + e1 + `\n","b":"` + b2 + `\nMIIEvR\n` + e2 + `\n"}` + "\nafter\n", false, "a\n" + m + "after\n"},
		{"a BEGIN inside a key that has not ended opens nothing", "before\n" + b1 + "\n" + one + b2 + "\n" + two + e2 + "\nafter\n", false, "before\n" + m + "after\n"},
		{"the log ends inside the second key", "before\n" + k1 + b2 + "\n" + two, false, "before\n" + m + m},
		{"the first armor line is the glued one: the text opens inside a key", "x\n" + e1 + k2 + "\nafter\n", false, m + m + "after\n"},
		// A window cut out of a log: its partial first line is dropped, and what is left can open
		// inside a key.
		{"cut window opens in a key whose END is run into the next BEGIN", "ial line\n" + one + e1 + k2 + "\nafter\n", true, om + m + m + "after\n"},
		{"cut window opens on the glued line", "ial line\n" + e1 + k2 + "\nafter\n", true, om + m + m + "after\n"},
		{"cut window opens on a one-line key and a BEGIN", "ial line\n" + b1 + "MIIEvQ" + e1 + k2 + "\nafter\n", true, om + m + "after\n"},
		{"cut window opens in the headers of a PGP key", "ial line\n" + gluedPGPHead + one + gluedPGPSum + pe + pgp(two) + "\nafter\n", true, om + m + m + "after\n"},
		{"cut window: the cut line is the glued one, and goes with its BEGIN", "PRIVATE KEY-----" + b2 + "\n" + two + e2 + "\nafter\n", true, om + m + "after\n"},
	} {
		got := LogTail(c.in, c.cut, 16<<10)
		if got != c.want {
			t.Errorf("%s:\ngot  %.300q\nwant %.300q", c.name, gluedShow(got), gluedShow(c.want))
		}
		if left := gluedLeft(got); len(left) > 0 {
			t.Errorf("%s: survives in the tail: %q", c.name, left)
		}
	}
}

// StripPrivateKeys, the stripper the PR body uses, reads armor lines the same way: the same
// shapes through it, with no log-tail steps around it.
func TestStripPrivateKeysGluedArmorLines(t *testing.T) {
	m := "[REDACTED PRIVATE KEY]\n"
	b1, e1 := armor(true, "RSA "), armor(false, "RSA ")
	b2, e2 := armor(true, "EC "), armor(false, "EC ")
	b3, e3 := armor(true, "OPENSSH "), armor(false, "OPENSSH ")
	one, two, three := gluedBody("ONE", 3), gluedBody("TWO", 3), gluedBody("THREE", 3)
	k1, k2, k3 := gluedPEM(b1, e1, one), gluedPEM(b2, e2, two), gluedPEM(b3, e3, three)
	for _, c := range []struct{ name, in, want string }{
		{"END then BEGIN on one line", "a\n" + k1 + k2 + "\nb\n", "a\n" + m + m + "b\n"},
		{"three keys glued", "a\n" + k1 + k2 + k3 + "\nb\n", "a\n" + m + m + m + "b\n"},
		{"a one-line key, then a BEGIN", "a\n" + b1 + "MIIEvQ" + e1 + k2 + "\nb\n", "a\n" + m + "b\n"},
		{"the text opens on a glued line", e1 + k2 + "\nb\n", m + m + "b\n"},
		{"no newline after the last END", "a\n" + k1 + k2, "a\n" + m + m},
		{"CRLF line ends", "a\r\n" + strings.ReplaceAll(k1+k2, "\n", "\r\n") + "\r\nb\r\n", "a\r\n" + m + m + "b\r\n"},
	} {
		got := StripPrivateKeys(c.in)
		if got != c.want {
			t.Errorf("%s:\ngot  %.300q\nwant %.300q", c.name, gluedShow(got), gluedShow(c.want))
		}
		if left := gluedLeft(got); len(left) > 0 {
			t.Errorf("%s: survives: %q", c.name, left)
		}
	}
}

// An END armor line outside any block (the text's first armor line is a BEGIN, so it does not
// open inside one) is no key text: the line is left as it was and writes no marker. A lone END
// line is the only armor line that stays; a BEGIN, with or without an END after it, is replaced.
func TestStripPrivateKeysStrayEndLineStays(t *testing.T) {
	m := "[REDACTED PRIVATE KEY]\n"
	b1, e1 := armor(true, "RSA "), armor(false, "RSA ")
	e2 := armor(false, "EC ")
	k1 := gluedPEM(b1, e1, gluedBody("ONE", 3))
	for _, c := range []struct{ name, in, want string }{
		{"after a whole key", "a\n" + k1 + "\nbetween\n" + e2 + "\nb\n", "a\n" + m + "between\n" + e2 + "\nb\n"},
		{"after a whole key, with text on the line", "a\n" + k1 + "\nbetween\nfound " + e2 + " here\nb\n", "a\n" + m + "between\nfound " + e2 + " here\nb\n"},
		{"twice, after a one-line key", "a\n" + b1 + "MIIEvQ" + e1 + "\n" + e2 + "\n" + e2 + "\nb\n", "a\n" + m + e2 + "\n" + e2 + "\nb\n"},
	} {
		if got := StripPrivateKeys(c.in); got != c.want {
			t.Errorf("%s:\ngot  %.300q\nwant %.300q", c.name, gluedShow(got), gluedShow(c.want))
		}
	}
}

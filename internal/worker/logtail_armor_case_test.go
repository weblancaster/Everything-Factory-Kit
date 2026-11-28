package worker

import (
	"strings"
	"testing"
)

// spelled builds a key armor line from halves, so that no whole armor line sits in this file: the
// dashes, the word BEGIN or END and the label, all passed through f (a letter-case mapping).
func spelled(f func(string) string, begin bool, label string) string {
	w := "-----BE" + "GIN "
	if !begin {
		w = "-----EN" + "D "
	}
	return f(w + label + "-----")
}

// alternating flips the case of the letters of s in turn, starting with upper case: "BeGiN pGp".
func alternating(s string) string {
	out := []byte(s)
	n := 0
	for i, c := range out {
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' {
			if n%2 == 0 {
				out[i] = strings.ToUpper(string(c))[0]
			} else {
				out[i] = strings.ToLower(string(c))[0]
			}
			n++
		}
	}
	return string(out)
}

// The armor lines of a private key are matched in any letter case: no tool writes them in lower
// case, but a log that a tool or a model rewrote might, and a key that stays in the tail because
// of its spelling reaches the next worker whole. Every shape a block has in upper case (complete,
// no END, no BEGIN, flattened onto one line) is stripped just the same, for every kind of key.
func TestLogTailArmorLetterCase(t *testing.T) {
	if got := alternating("-----BEGIN pgp key"); got != "-----BeGiN pGp KeY" {
		t.Fatalf("alternating: %q", got)
	}
	key := "[REDACTED PRIVATE KEY]\n"
	om := OmittedMarker + "\n"
	body := strings.Repeat(pgpLine, 3)
	for _, sp := range []struct {
		name string
		f    func(string) string
	}{
		{"lower case", strings.ToLower},
		{"alternating case", alternating},
	} {
		for _, label := range []string{"PGP PRIVATE KEY BLOCK", "PGP SECRET KEY BLOCK", "PRIVATE KEY", "RSA PRIVATE KEY", "OPENSSH PRIVATE KEY"} {
			b, e := spelled(sp.f, true, label), spelled(sp.f, false, label)
			if b == strings.ToUpper(b) {
				t.Fatalf("%s: %q is in upper case already", sp.name, b)
			}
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

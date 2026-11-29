package worker

import (
	"bytes"
	"context"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// pump keeps a key's body out of worker.log by blanking every line from a BEGIN armor line through
// the END line. Two armor lines can stand on one line: a log that joins lines, a JSON log that
// flattens a pair of pasted keys, a one-line key with another BEGIN after it, an END run into the
// next key's BEGIN. The armor lines on a line are read in the order they stand: the last one
// decides whether a block is open after the line (a BEGIN opens one, an END closes it), and a line
// with none changes nothing. pump used to close a block on ANY END and to open one only for a
// BEGIN with no END after it, so an END run into the next BEGIN ended the block the line opened:
// the second key's body reached worker.log in the clear. Nothing there marks it either, because
// the glued line is written as [REDACTED], so the retry capsule's LogTail finds no armor line when
// the run ends inside that key and quotes the body.
//
// Every test below goes through the real writer: worker.Run on a `cat` of the text, and pump itself
// (read from memory) for the 4000 random texts of the model. The keys are synthetic: no line of
// them is real key text. The armor lines come from armor, spelled and pgpArmor (built from halves,
// so that no whole armor line sits in this file), and every body line starts with SYNTHETICPUMP and
// the key's name.

// pumpBody is n body lines of the synthetic key called name.
func pumpBody(name string, n int) string {
	var b strings.Builder
	for i := 0; i < n; i++ {
		fmt.Fprintf(&b, "SYNTHETICPUMP%s%02d0123456789abcdefghijklmnopqrstuvwxyzABCDEF\n", name, i)
	}
	return b.String()
}

// pumpBlank is s as pump writes it inside a block: each line replaced by [REDACTED], with its
// newline when it has one (a line cut by the end of the log has none).
func pumpBlank(s string) string {
	var b strings.Builder
	for _, l := range strings.SplitAfter(s, "\n") {
		if l == "" {
			continue
		}
		b.WriteString("[REDACTED]")
		if strings.HasSuffix(l, "\n") {
			b.WriteString("\n")
		}
	}
	return b.String()
}

// pumpShow is s with its dashes turned into tildes, for a failure message.
func pumpShow(s string) string { return strings.ReplaceAll(s, "-----", "~~~~~") }

// pumpLeaked counts what of the synthetic keys is left in log: a body line, an armor header, a
// checksum line.
func pumpLeaked(log string) int {
	n := 0
	for _, s := range []string{"SYNTHETICPUMP", "Version: GnuPG", "Comment: synthetic", "=Ab1C"} {
		n += strings.Count(log, s)
	}
	return n
}

// pumpLog is the worker.log of a worker that prints in and ends: worker.Run on a cat of the text.
func pumpLog(t *testing.T, in string) string {
	t.Helper()
	f := filepath.Join(t.TempDir(), "out.txt")
	if err := os.WriteFile(f, []byte(in), 0o600); err != nil {
		t.Fatal(err)
	}
	var log bytes.Buffer
	if _, err := Run(context.Background(), Spec{Argv: []string{"cat", f}, Log: &log, Timeout: 10 * time.Second}); err != nil {
		t.Fatal(err)
	}
	return log.String()
}

// pumpCase is one worker output: before, then key (every line of it is blanked: from the first
// BEGIN through the last END, or to the end of the log when a key is not closed), then after
// (written as it is). The log pump writes is before + pumpBlank(key) + after.
type pumpCase struct {
	name, before, key, after string
}

// pumpCheck runs the case through worker.Run and compares worker.log with what the contract says.
func pumpCheck(t *testing.T, c pumpCase) {
	t.Helper()
	got := pumpLog(t, c.before+c.key+c.after)
	if want := c.before + pumpBlank(c.key) + c.after; got != want {
		t.Errorf("%s: worker.log has %d key lines left\n got: %q\nwant: %q", c.name, pumpLeaked(got), pumpShow(got), pumpShow(want))
	}
}

// The shapes the armor lines of two or three keys can take on a line, and the controls that must
// not change: text, a lone END, a BEGIN with no END, two keys on separate lines.
func TestPumpKeepsGluedKeyBodiesOutOfTheLog(t *testing.T) {
	skipWindows(t)
	b1, e1 := armor(true, "RSA "), armor(false, "RSA ")
	b2, e2 := armor(true, "EC "), armor(false, "EC ")
	b3, e3 := armor(true, "OPENSSH "), armor(false, "OPENSSH ")
	one, two, three := pumpBody("ONE", 3), pumpBody("TWO", 3), pumpBody("THREE", 3)
	crlf := func(s string) string { return strings.ReplaceAll(s, "\n", "\r\n") }
	for _, c := range []pumpCase{
		// An END run into the next BEGIN ends the first key and opens the second.
		{"END run into BEGIN", "before\n", b1 + "\n" + one + e1 + b2 + "\n" + two + e2 + "\n", "after\n"},
		{"END run into BEGIN, text around the armor lines", "before\n", b1 + "\n" + one + "tail " + e1 + " and " + b2 + " head\n" + two + e2 + "\n", "after\n"},
		{"END and BEGIN share their dashes", "before\n", b1 + "\n" + one + e1 + "BE" + "GIN EC PRIVATE KEY-----\n" + two + e2 + "\n", "after\n"},
		{"END run into BEGIN, CRLF line ends", "before\r\n", crlf(b1 + "\n" + one + e1 + b2 + "\n" + two + e2 + "\n"), "after\r\n"},
		// The worker ends inside the second key: nothing marks it in the log.
		{"END run into BEGIN, the log ends inside the second key", "before\n", b1 + "\n" + one + e1 + b2 + "\n" + two, ""},
		{"END run into BEGIN, the log ends inside a body line", "before\n", b1 + "\n" + one + e1 + b2 + "\n" + strings.TrimSuffix(two, "\n"), ""},
		{"END run into BEGIN, the log ends with that line", "before\n", b1 + "\n" + one + e1 + b2 + "\n", ""},
		// A one-line key with another BEGIN after it.
		{"a one-line key, then BEGIN", "before\n", b1 + "MIIEvQ" + e1 + b2 + "\n" + two + e2 + "\n", "after\n"},
		{"a one-line key, then BEGIN, the log ends inside the second key", "before\n", b1 + "MIIEvQ" + e1 + b2 + "\n" + two, ""},
		{"text before a one-line key stays", "log: ", b1 + "MIIEvQ" + e1 + b2 + "\n" + two + e2 + "\n", "after\n"},
		// Three keys.
		{"three keys run together", "before\n", b1 + "\n" + one + e1 + b2 + "\n" + two + e2 + b3 + "\n" + three + e3 + "\n", "after\n"},
		{"three keys run together, the log ends inside the third", "before\n", b1 + "\n" + one + e1 + b2 + "\n" + two + e2 + b3 + "\n" + three, ""},
		{"a one-line key, then two keys run together", "before\n", b1 + "MIIEvQ" + e1 + b2 + "\n" + two + e2 + b3 + "\n" + three + e3 + "\n", "after\n"},
		// The last armor line on a line is an END: the line ends outside a block.
		{"two one-line keys run together", "before\n", b1 + "AAAA" + e1 + b2 + "BBBB" + e2 + "\n", "after\n"},
		{"two flattened keys on one JSON line", "{\"a\":\"", b1 + "\\nAAAA\\n" + e1 + "\\n\",\"b\":\"" + b2 + "\\nBBBB\\n" + e2 + "\\n\"}\n", "after\n"},
		// Controls: what pump wrote before, it writes now.
		{"two keys on separate lines", "before\n", b1 + "\n" + one + e1 + "\n" + b2 + "\n" + two + e2 + "\n", "after\n"},
		{"ordinary text", "alpha\nbeta gamma\n\n  indented\nomega", "", ""},
		{"a lone END line opens nothing", "a\n" + e1 + "\nafter\n", "", ""},
		{"a lone END with text on both sides opens nothing", "x " + e1 + " y\nafter\n", "", ""},
		{"a lone END after a complete key opens nothing", "", b1 + "\n" + one + e1 + "\n", e2 + "\nafter\n"},
		{"a lone END run into a BEGIN opens the key", "x" + e1, b2 + "\n" + two + e2 + "\n", "after\n"},
		{"a BEGIN with no END blanks the rest of the log", "before\n", b1 + "\n" + one + "after\n", ""},
	} {
		t.Run(c.name, func(t *testing.T) { pumpCheck(t, c) })
	}
}

// A glued pair is read the same in every spelling pump takes for an armor line: any label (a
// certificate or a public key is blanked as well), runs of spaces between the words and before the
// closing dashes, a PGP key's armor headers, blank line and checksum line, and the PGP 2.x SECRET
// for PRIVATE.
func TestPumpGluedKeysInEverySpellingItTakes(t *testing.T) {
	skipWindows(t)
	for _, label := range []string{
		"PRIVATE KEY", "RSA PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "OPENSSH PRIVATE KEY",
		"PGP PRIVATE KEY BLOCK", "PGP SECRET KEY BLOCK",
		"PRIVATE   KEY", "PGP  SECRET  KEY  BLOCK ", " RSA PRIVATE KEY", "RSA PRIVATE KEY  ",
		"CERTIFICATE", "PGP PUBLIC KEY BLOCK",
	} {
		b, e := spelled(strings.ToUpper, true, label), spelled(strings.ToUpper, false, label)
		head, sum := "", ""
		if strings.Contains(label, "PGP") { // armor headers and a blank line, the body, a checksum line
			head, sum = pgpHeaders+"\n", pgpSum
		}
		one, two := head+pumpBody("ONE", 3)+sum, head+pumpBody("TWO", 3)+sum
		for _, c := range []pumpCase{
			{"END run into BEGIN", "before\n", b + "\n" + one + e + b + "\n" + two + e + "\n", "after\n"},
			{"END run into BEGIN, the log ends inside the second key", "before\n", b + "\n" + one + e + b + "\n" + two, ""},
			{"a one-line key, then BEGIN", "before\n", b + "MIIEvQ" + e + b + "\n" + two + e + "\n", "after\n"},
		} {
			t.Run(strings.TrimSpace(label)+"/"+c.name, func(t *testing.T) { pumpCheck(t, c) })
		}
	}
}

// The chain of the leak: worker.Run writes worker.log, and the next attempt's capsule quotes
// LogTail of its end. A run that ends inside the second glued key left no armor line for LogTail
// to go by, so it quoted the body. Nothing of either key may be in the log or in the tail, for the
// whole log and for a window cut out of it.
func TestPumpGluedKeysNeverReachTheRetryTail(t *testing.T) {
	skipWindows(t)
	b1, e1 := armor(true, "RSA "), armor(false, "RSA ")
	b2, e2 := armor(true, "EC "), armor(false, "EC ")
	b3 := armor(true, "OPENSSH ")
	one, two, three := pumpBody("ONE", 3), pumpBody("TWO", 3), pumpBody("THREE", 3)
	filler := strings.Repeat("a plain progress line of the worker, which keeps the window busy.\n", 1100) // over 64 KiB
	for _, c := range []struct{ name, in string }{
		{"the log is complete", "before\n" + b1 + "\n" + one + e1 + b2 + "\n" + two + e2 + "\nafter\n"},
		{"the worker ended inside the second key", "before\n" + b1 + "\n" + one + e1 + b2 + "\n" + two},
		{"the worker ended inside the third key", "before\n" + b1 + "\n" + one + e1 + b2 + "\n" + two + e2 + b3 + "\n" + three},
		{"a one-line key, then BEGIN; the worker ended inside the second key", "before\n" + b1 + "MIIEvQ" + e1 + b2 + "\n" + two},
		{"the second key's END is followed by 64 KiB of text", "before\n" + b1 + "\n" + one + e1 + b2 + "\n" + two + e2 + "\n" + filler},
		{"the worker ended inside the second key, after a filler", filler + b1 + "\n" + one + e1 + b2 + "\n" + two},
	} {
		t.Run(c.name, func(t *testing.T) {
			log := pumpLog(t, c.in)
			if n := pumpLeaked(log); n != 0 {
				t.Errorf("%d key lines in worker.log:\n%s", n, pumpShow(log))
			}
			windows := map[string]string{"whole log": LogTail(log, false, 64<<10)}
			for _, w := range []int{40, 200, 1000, 70000} { // a window that starts inside the keys, and one that holds the filler
				if w < len(log) {
					windows[fmt.Sprintf("last %d bytes", w)] = LogTail(log[len(log)-w:], true, 16<<10)
				}
			}
			for name, tail := range windows {
				if n := pumpLeaked(tail); n != 0 || strings.Contains(tail, "-----") {
					t.Errorf("%d key lines in the retry capsule's tail (%s):\n%s", n, name, pumpShow(tail))
				}
			}
		})
	}
}

// pumpString is what pump writes for in, read from memory.
func pumpString(in string) string {
	var out bytes.Buffer
	pump(strings.NewReader(in), &lockedWriter{w: &out}, func() {})
	return out.String()
}

// pumpModel is what pump has to write, read off the text one armor marker at a time instead of the
// way pump decides it. Every line is written as Redact writes it, or as [REDACTED] (with its
// newline) when a block was open before it. A block is open after a line when the last armor
// marker on it is a BEGIN, closed when it is an END, and as it was when the line has none.
func pumpModel(in string) string {
	var out strings.Builder
	open := false
	for len(in) > 0 {
		line := in
		if i := strings.IndexByte(in, '\n'); i >= 0 {
			line = in[:i+1]
		}
		in = in[len(line):]
		if open {
			out.WriteString(pumpBlank(line))
		} else {
			out.WriteString(Redact(line))
		}
		for i := 0; i < len(line); i++ {
			switch {
			case strings.HasPrefix(line[i:], "-----BEGIN"):
				open = true
			case strings.HasPrefix(line[i:], "-----END"):
				open = false
			}
		}
	}
	return out.String()
}

// pumpGlued says that a line of in holds an END with a BEGIN after it: the shape pump got wrong.
func pumpGlued(in string) bool {
	for _, l := range strings.SplitAfter(in, "\n") {
		if e := strings.Index(l, "-----END"); e >= 0 && strings.LastIndex(l, "-----BEGIN") > e {
			return true
		}
	}
	return false
}

// pumpFragments is what the randomized texts are made of: armor lines (of keys, a certificate and a
// PGP block), body lines, a secret that Redact takes, bare words and line ends of both kinds.
func pumpFragments() []string {
	return []string{
		armor(true, "RSA "), armor(false, "RSA "), armor(true, ""), armor(false, ""),
		spelled(strings.ToUpper, true, "CERTIFICATE"), spelled(strings.ToUpper, false, "CERTIFICATE"),
		pgpArmor(true, "SECRET"), pgpArmor(false, "SECRET"),
		"BE" + "GIN", "EN" + "D", "-----", "x ", "MIIEvQ", "body0123", " ", "\t", fakeToken("ghp_", 36),
		"\n", "\n", "\n", "\r\n",
	}
}

// pumpRandomText is up to n fragments put together at random: lines with several armor lines, with
// none, a block that never ends, an END with no BEGIN.
func pumpRandomText(r *rand.Rand, n int) string {
	frags := pumpFragments()
	var doc strings.Builder
	for k := r.Intn(n); k >= 0; k-- {
		doc.WriteString(frags[r.Intn(len(frags))])
	}
	return doc.String()
}

// pump writes what the model says for 4000 random texts, each read from the start.
func TestPumpMatchesTheMarkerModel(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	glued := 0
	for i := 0; i < 4000; i++ {
		in := pumpRandomText(r, 16)
		if pumpGlued(in) {
			glued++
		}
		if got, want := pumpString(in), pumpModel(in); got != want {
			t.Fatalf("text %d %q:\n got: %q\nwant: %q", i, pumpShow(in), pumpShow(got), pumpShow(want))
		}
	}
	if glued < 200 {
		t.Fatalf("only %d of 4000 texts hold an END with a BEGIN after it on one line: the generator no longer reaches the shape", glued)
	}
}

// The same through the real writer: worker.Run on a cat of long random texts, in which a block that
// one stretch leaves open runs into the next.
func TestPumpThroughRunMatchesTheMarkerModel(t *testing.T) {
	skipWindows(t)
	r := rand.New(rand.NewSource(2))
	for i := 0; i < 25; i++ {
		in := pumpRandomText(r, 600)
		if got, want := pumpLog(t, in), pumpModel(in); got != want {
			t.Fatalf("text %d %q:\n got: %q\nwant: %q", i, pumpShow(in), pumpShow(got), pumpShow(want))
		}
	}
}

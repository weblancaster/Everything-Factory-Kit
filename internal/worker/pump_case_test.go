package worker

import (
	"bytes"
	"math/rand"
	"strings"
	"testing"
)

// pump reads the armor lines of a block in any letter case. It took only an upper-case BEGIN and
// END for armor, so a key whose armor lines a tool or a model had rewritten in lower case (five
// dashes, begin, rsa private key, five dashes) went to worker.log whole: BEGIN line, body and END
// line, and `efk task log` prints that file as it is. An upper-case BEGIN closed by a lower-case
// END left the block open and blanked the rest of the log.
//
// What stays: pump still takes any label (a certificate or a public key block is blanked as well),
// the last armor line on a line still decides whether a block is open after it, and a BEGIN line
// outside a block is still replaced from its marker to the end of the line, with the text before
// the marker kept. The tests below pin that an armor line is treated the same whatever its letter
// case, next to the upper-case tests of pump_glued_test.go, which this file does not touch.
//
// The keys are synthetic: no line of them is real key text. The armor lines are built from halves
// (spelled, pgpArmor), so that no whole armor line sits in this file, and every body line starts
// with SYNTHETICPUMP and the key's name.

// pumpSpellings are the ways the tests write the words of an armor line in a log that a tool or a
// model rewrote: the whole line goes through f.
var pumpSpellings = []struct {
	name string
	f    func(string) string
}{
	{"lower case", strings.ToLower},
	{"title case", pumpTitle},
	{"alternating case", alternating},
}

// pumpTitle spells each word of s with a capital and the rest in lower case, the dashes aside: the
// words of an armor line come out as Begin Rsa Private Key.
func pumpTitle(s string) string {
	b := []byte(strings.ToLower(s))
	start := true
	for i, c := range b {
		switch {
		case c == ' ' || c == '-':
			start = true
		case start && c >= 'a' && c <= 'z':
			b[i] = c - 'a' + 'A'
			start = false
		default:
			start = false
		}
	}
	return string(b)
}

// pumpLabels are the blocks the tests write: private keys of every kind, and the armor that pump
// blanks as well (a certificate, a public key, a signature, a message). head stands between a PGP
// block's BEGIN line and its body (armor headers, a blank line), sum is its checksum line.
var pumpLabels = []struct{ label, head, sum string }{
	{"RSA PRIVATE KEY", "", ""},
	{"PRIVATE KEY", "", ""},
	{"OPENSSH PRIVATE KEY", "", ""},
	{"PGP PRIVATE KEY BLOCK", pgpHeaders + "\n", pgpSum},
	{"PGP SECRET KEY BLOCK", pgpHeaders + "\n", pgpSum},
	{"RSA  PRIVATE   KEY ", "", ""},
	{"CERTIFICATE", "", ""},
	{"PUBLIC KEY", "", ""},
	{"PGP PUBLIC KEY BLOCK", pgpHeaders + "\n", pgpSum},
	{"PGP SIGNATURE", pgpHeaders + "\n", pgpSum},
	{"PGP MESSAGE", pgpHeaders + "\n", pgpSum},
}

// The defect, as it was found: a lower-case key (BEGIN line, one body line, END line) reached
// worker.log as three lines of text. Each of the three is [REDACTED], through pump alone and
// through the real writer.
func TestPumpBlanksALowerCaseKeyLineByLine(t *testing.T) {
	skipWindows(t)
	b, e := spelled(strings.ToLower, true, "RSA PRIVATE KEY"), spelled(strings.ToLower, false, "RSA PRIVATE KEY")
	in := b + "\n" + pumpBody("LOWER", 1) + e + "\n"
	for _, c := range []struct{ name, got string }{{"pump", pumpString(in)}, {"worker.Run", pumpLog(t, in)}} {
		if want := "[REDACTED]\n[REDACTED]\n[REDACTED]\n"; c.got != want {
			t.Errorf("%s: %d body lines and %d armor line marks in worker.log: %q, want %q", c.name,
				strings.Count(c.got, "SYNTHETICPUMP"), strings.Count(c.got, "-----"), pumpShow(c.got), want)
		}
	}
}

// A block is blanked from its BEGIN line through its END line, text before and after it stays,
// for every label pump takes in every spelling the tests know: lower, title (Begin Rsa Private
// Key) and alternating case.
func TestPumpBlanksKeysWhateverTheLetterCaseOfTheArmor(t *testing.T) {
	skipWindows(t)
	for _, sp := range pumpSpellings {
		for _, l := range pumpLabels {
			b, e := spelled(sp.f, true, l.label), spelled(sp.f, false, l.label)
			if b == strings.ToUpper(b) || e == strings.ToUpper(e) {
				t.Fatalf("%s: %q or %q is in upper case already", sp.name, b, e)
			}
			key := b + "\n" + l.head + pumpBody("ONE", 3) + l.sum + e + "\n"
			t.Run(sp.name+"/"+strings.TrimSpace(l.label), func(t *testing.T) {
				pumpCheck(t, pumpCase{"complete block", "before\n", key, "after\n"})
				pumpCheck(t, pumpCase{"the log ends inside the block", "before\n", b + "\n" + l.head + pumpBody("ONE", 3), ""})
			})
		}
	}
}

// The armor lines on one line are read in the order they stand, whatever their case: the last one
// decides whether a block is open after the line (pump_glued_test.go has the upper-case cases).
func TestPumpReadsArmorLinesOfDifferentCasesInTheOrderTheyStand(t *testing.T) {
	skipWindows(t)
	up := func(begin bool, label string) string { return spelled(strings.ToUpper, begin, label) }
	lo := func(begin bool, label string) string { return spelled(strings.ToLower, begin, label) }
	ti := func(begin bool, label string) string { return spelled(pumpTitle, begin, label) }
	one, two, three := pumpBody("ONE", 3), pumpBody("TWO", 3), pumpBody("THREE", 3)
	const rsa, ec, ssh = "RSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY"
	for _, c := range []pumpCase{
		// An END run into the next BEGIN ends the first key and opens the second.
		{"lower END run into upper BEGIN", "before\n", up(true, rsa) + "\n" + one + lo(false, rsa) + up(true, ec) + "\n" + two + up(false, ec) + "\n", "after\n"},
		{"upper END run into lower BEGIN", "before\n", up(true, rsa) + "\n" + one + up(false, rsa) + lo(true, ec) + "\n" + two + lo(false, ec) + "\n", "after\n"},
		{"lower END run into lower BEGIN", "before\n", lo(true, rsa) + "\n" + one + lo(false, rsa) + lo(true, ec) + "\n" + two + lo(false, ec) + "\n", "after\n"},
		{"title END run into title BEGIN", "before\n", ti(true, rsa) + "\n" + one + ti(false, rsa) + ti(true, ec) + "\n" + two + ti(false, ec) + "\n", "after\n"},
		{"lower END run into lower BEGIN, the log ends inside the second key", "before\n", lo(true, rsa) + "\n" + one + lo(false, rsa) + lo(true, ec) + "\n" + two, ""},
		{"lower END run into lower BEGIN, the log ends with that line", "before\n", lo(true, rsa) + "\n" + one + lo(false, rsa) + lo(true, ec) + "\n", ""},
		{"lower END run into lower BEGIN, CRLF line ends", "before\r\n", strings.ReplaceAll(lo(true, rsa)+"\n"+one+lo(false, rsa)+lo(true, ec)+"\n"+two+lo(false, ec)+"\n", "\n", "\r\n"), "after\r\n"},
		// A one-line key with another BEGIN after it.
		{"a one-line lower-case key, then a BEGIN", "before\n", lo(true, rsa) + "MIIEvQ" + lo(false, rsa) + lo(true, ec) + "\n" + two + lo(false, ec) + "\n", "after\n"},
		{"a one-line upper-case key, then a lower-case BEGIN", "before\n", up(true, rsa) + "MIIEvQ" + up(false, rsa) + lo(true, ec) + "\n" + two + lo(false, ec) + "\n", "after\n"},
		// Three keys, three spellings.
		{"three keys run together, in three cases", "before\n", up(true, rsa) + "\n" + one + lo(false, rsa) + ti(true, ec) + "\n" + two + up(false, ec) + lo(true, ssh) + "\n" + three + ti(false, ssh) + "\n", "after\n"},
		// The text before a BEGIN on its line stays, as it does for an upper-case one.
		{"text before a lower-case BEGIN stays", "log: ", lo(true, rsa) + "\n" + one + lo(false, rsa) + "\n", "after\n"},
		{"text before a lower-case BEGIN run in after an END stays", "log: ", lo(true, rsa) + "\n" + one + lo(false, rsa) + lo(true, ec) + "\n" + two + lo(false, ec) + "\n", "after\n"},
		// A lone END opens nothing, in any case: the line is written as it is.
		{"a lone lower-case END line opens nothing", "a\n" + lo(false, rsa) + "\nafter\n", "", ""},
		{"a lone lower-case END with text on both sides opens nothing", "x " + lo(false, rsa) + " y\nafter\n", "", ""},
		{"a lone lower-case END after a complete key opens nothing", "", lo(true, rsa) + "\n" + one + lo(false, rsa) + "\n", lo(false, ec) + "\nafter\n"},
		{"a lone lower-case END run into a lower-case BEGIN opens the key", "x" + lo(false, rsa), lo(true, ec) + "\n" + two + lo(false, ec) + "\n", "after\n"},
		// A BEGIN with no END blanks the rest of the log, in any case.
		{"a lower-case BEGIN with no END blanks the rest of the log", "before\n", lo(true, rsa) + "\n" + one + "after\n", ""},
	} {
		t.Run(c.name, func(t *testing.T) { pumpCheck(t, c) })
	}
}

// An END of any case closes the block a BEGIN of any case opened. pump used to see only an
// upper-case END, so an upper-case BEGIN closed by a lower-case END (a key a tool rewrote on its
// way to the log) blanked every line after it, the log's end included.
func TestPumpClosesABlockWithAnENDOfAnyCase(t *testing.T) {
	skipWindows(t)
	const rsa = "RSA PRIVATE KEY"
	after := "after one\nafter two\nafter three\n"
	one := pumpBody("ONE", 3)
	for _, sp := range []struct {
		name string
		f    func(string) string
	}{{"upper", strings.ToUpper}, {"lower", strings.ToLower}, {"title", pumpTitle}, {"alternating", alternating}} {
		for _, sq := range []struct {
			name string
			f    func(string) string
		}{{"upper", strings.ToUpper}, {"lower", strings.ToLower}, {"title", pumpTitle}, {"alternating", alternating}} {
			key := spelled(sp.f, true, rsa) + "\n" + one + spelled(sq.f, false, rsa) + "\n"
			t.Run(sp.name+" BEGIN, "+sq.name+" END", func(t *testing.T) {
				pumpCheck(t, pumpCase{"the lines after the END stay", "before\n", key, after})
			})
		}
	}
}

// pumpNearMisses are lines that read like an armor line and are none: a word `begin` or `end`, a
// marker with too few dashes, a space after them, a letter missing, the dashes behind the word.
var pumpNearMisses = []string{
	"we begin the build",
	"the end of the log",
	"Begin: step one; End: step two",
	"----begin: four dashes",
	"----END: four dashes",
	"----- begin: a space after the dashes",
	"----- END: a space after the dashes",
	"-----",
	"-----bgin and -----ned",
	"-----BEGI and -----EN",
	"begin----- end-----",
	"BEGIN RSA PRIVATE KEY, with no dashes",
	"x-----EN",
}

// What is no armor line is written as it was: it opens no block, so the lines below it stay (the
// last of them is `after`, which a marker that matched too much would blank).
func TestPumpKeepsWhatIsNotAnArmorLine(t *testing.T) {
	skipWindows(t)
	pumpCheck(t, pumpCase{"words and near misses", strings.Join(pumpNearMisses, "\n") + "\nafter\n", "", ""})
}

// Inside a block they are part of the block, and none of them ends it: the lower-case key below
// has them between its body lines, and goes on to its real END line. What follows the key is
// written as it is, near misses included.
func TestPumpNearMissesNeitherOpenNorCloseABlock(t *testing.T) {
	skipWindows(t)
	b, e := spelled(strings.ToLower, true, "RSA PRIVATE KEY"), spelled(strings.ToLower, false, "RSA PRIVATE KEY")
	misses := strings.Join(pumpNearMisses, "\n") + "\n"
	key := b + "\n" + pumpBody("ONE", 2) + misses + pumpBody("TWO", 2) + e + "\n"
	pumpCheck(t, pumpCase{"near misses inside a lower-case key", "before\n", key, misses + "after\n"})
}

// A lower-case BEGIN line outside a block goes through Redact as an upper-case one does: a secret
// before the marker is replaced, the marker and the rest of the line become [REDACTED], and the
// block it opens is blanked line by line.
func TestPumpRedactsTheLineOfALowerCaseBEGIN(t *testing.T) {
	skipWindows(t)
	b, e := spelled(strings.ToLower, true, "RSA PRIVATE KEY"), spelled(strings.ToLower, false, "RSA PRIVATE KEY")
	in := "token " + fakeToken("ghp_", 36) + " then " + b + " and the rest of the line\n" + pumpBody("ONE", 2) + e + "\nafter\n"
	want := "token [REDACTED] then [REDACTED]\n[REDACTED]\n[REDACTED]\n[REDACTED]\nafter\n"
	for _, c := range []struct{ name, got string }{{"pump", pumpString(in)}, {"worker.Run", pumpLog(t, in)}} {
		if c.got != want {
			t.Errorf("%s: got %q, want %q", c.name, pumpShow(c.got), want)
		}
	}
}

// writerLine is what the log writer writes for one line.
func writerLine(s string) string {
	var out bytes.Buffer
	(&lockedWriter{w: &out}).line(s)
	return out.String()
}

// The log writer writes a BEGIN line as Redact writes an upper-case one, whatever the case of its
// marker, even where another rule of Redact reaches into the marker: a Slack token run into it
// (the token pattern takes dashes and letters) comes out as it does for the upper-case line. A
// line with no marker, a line with five dashes and no marker, and a line with several markers
// (the first one may be taken by a secret that runs into it, and then the second decides) are as
// they are for the upper-case spelling.
func TestLogWriterReadsABEGINMarkerInAnyCase(t *testing.T) {
	up, lo, ti := "-----BE"+"GIN", "-----be"+"gin", "-----Be"+"gin"
	slack := "xox" + "b-1234567890-abcdef"
	for _, c := range []struct{ name, in, want string }{
		{"upper case", "x " + up + " RSA PRIVATE KEY-----\n", "x [REDACTED]\n"},
		{"lower case", "x " + lo + " rsa private key-----\n", "x [REDACTED]\n"},
		{"title case", "x " + ti + " Rsa Private Key-----\n", "x [REDACTED]\n"},
		{"no marker", "a plain line\n", "a plain line\n"},
		{"five dashes and no marker", "----- begin\n-----\n", "----- begin\n-----\n"},
		{"the first of two markers decides", "a " + lo + " b " + up + " c\n", "a [REDACTED]\n"},
		{"a secret before the marker", "token " + fakeToken("ghp_", 36) + " " + lo + " x\n", "token [REDACTED] [REDACTED]\n"},
		{"CRLF: the marker takes the carriage return too", "x " + lo + " rsa private key-----\r\n", "x [REDACTED]\n"},
		{"a Slack token run into an upper-case marker", slack + up + " RSA PRIVATE KEY-----\n", "[REDACTED][REDACTED]\n"},
		{"a Slack token run into a lower-case marker", slack + lo + " rsa private key-----\n", "[REDACTED][REDACTED]\n"},
		{"a secret value that runs into the first marker leaves the second one to decide", "password=" + fakeToken("", 40) + up + " x " + lo + " rest\n", "password=[REDACTED] x [REDACTED]\n"},
	} {
		if got := writerLine(c.in); got != c.want {
			t.Errorf("%s: the writer wrote %q for %q, want %q", c.name, pumpShow(got), pumpShow(c.in), c.want)
		}
	}
}

// pumpRespell is doc with the word of each armor marker (BEGIN or END right behind five dashes)
// written by pick, and nothing else changed: the label, the text around it and the line ends stay.
func pumpRespell(doc string, pick func(word string) string) string {
	var b strings.Builder
	for i := 0; i < len(doc); {
		switch {
		case strings.HasPrefix(doc[i:], "-----BEGIN"):
			b.WriteString("-----" + pick("BEGIN"))
			i += len("-----BEGIN")
		case strings.HasPrefix(doc[i:], "-----END"):
			b.WriteString("-----" + pick("END"))
			i += len("-----END")
		default:
			b.WriteByte(doc[i])
			i++
		}
	}
	return b.String()
}

// pumpRespeller is one way of writing the word of an armor marker.
type pumpRespeller struct {
	name string
	pick func(word string) string
}

// pumpRespellers are the spellings the random texts are written in. A random spelling may leave a
// word in upper case: that is one of its outcomes.
func pumpRespellers(r *rand.Rand) []pumpRespeller {
	return []pumpRespeller{
		{"lower case", strings.ToLower},
		{"title case", func(w string) string { return w[:1] + strings.ToLower(w[1:]) }},
		{"alternating case", alternating},
		{"random case", func(w string) string {
			out := []byte(w)
			for i := range out {
				if r.Intn(2) == 0 {
					out[i] += 'a' - 'A'
				}
			}
			return string(out)
		}},
	}
}

// pumpCaseText is up to n fragments put together at random: those of TestPumpMatchesTheMarkerModel
// (keys of several kinds, a certificate, a PGP block, bare BEGIN and END words and dashes that make
// markers of their own, a secret, LF and CRLF) and the shapes that reach into a marker from the
// outside: a token or a `key=` value that runs into it, a Slack token, a marker short of a letter
// or a dash. Lines come out with several markers, blocks that never end, an END with no BEGIN.
func pumpCaseText(r *rand.Rand, n int) string {
	frags := append(pumpFragments(), "xox"+"b-1234567890-abcdef", "key=", "password: ", fakeToken("", 40),
		"sk-"+fakeToken("", 20), "AKIA"+"0123456789ABCDEF", "----", "-----BEGI", "-----EN", "'", "\"")
	var doc strings.Builder
	for k := r.Intn(n); k >= 0; k-- {
		doc.WriteString(frags[r.Intn(len(frags))])
	}
	return doc.String()
}

// pump treats an armor line of any letter case the way it treats the upper-case one. That is the
// whole contract, and it holds for every text, so the test states it for random texts: writing a
// text with the words of its armor markers respelled gives the log that the upper-case text gives,
// up to the letter case of the lines that are written as they are (an END with no block open).
func TestPumpIgnoresTheLetterCaseOfArmorWords(t *testing.T) {
	r := rand.New(rand.NewSource(3))
	respelled, blanked := 0, 0
	for i := 0; i < 2000; i++ {
		doc := pumpCaseText(r, 16)
		base := pumpString(doc)
		if strings.Contains(base, "[REDACTED]") {
			blanked++
		}
		for _, sp := range pumpRespellers(r) {
			v := pumpRespell(doc, sp.pick)
			if v != doc {
				respelled++
			}
			if got, want := strings.ToLower(pumpString(v)), strings.ToLower(base); got != want {
				t.Fatalf("text %d, %s:\n  text: %q\n   got: %q\n  want: %q", i, sp.name, pumpShow(v), pumpShow(got), pumpShow(want))
			}
		}
	}
	if respelled < 4000 || blanked < 1000 {
		t.Fatalf("the generator reaches too little: %d respelled texts of 8000, %d of 2000 that pump blanks something in", respelled, blanked)
	}
}

// The same through the real writer: worker.Run on a cat of long random texts, in which a block
// that one stretch leaves open runs into the next.
func TestPumpThroughRunIgnoresTheLetterCaseOfArmorWords(t *testing.T) {
	skipWindows(t)
	r := rand.New(rand.NewSource(4))
	for i := 0; i < 12; i++ {
		doc := pumpCaseText(r, 600)
		base := pumpLog(t, doc)
		for _, sp := range pumpRespellers(r) {
			v := pumpRespell(doc, sp.pick)
			if got, want := strings.ToLower(pumpLog(t, v)), strings.ToLower(base); got != want {
				t.Fatalf("text %d, %s:\n  text: %q\n   got: %q\n  want: %q", i, sp.name, pumpShow(v), pumpShow(got), pumpShow(want))
			}
		}
	}
}

// The chain of the leak: worker.Run writes worker.log, and the next attempt's capsule quotes
// LogTail of its end. LogTail reads a key's armor lines in any case, so the capsule was never the
// place the lower-case key leaked (the log on disk and `efk task log` were), but the two meet
// here: a log in which the BEGIN line stayed behind while the END line was blanked would make
// LogTail take the rest of the tail for a key with no end, and the lines after the key would be
// gone from the capsule. So the tail has to be the log as it was written: nothing of the key, all
// of what follows it, for the whole log and for a window cut out of it.
func TestPumpedLowerCaseKeysReachTheRetryTailAsBlankLines(t *testing.T) {
	skipWindows(t)
	lo := func(begin bool) string { return spelled(strings.ToLower, begin, "RSA PRIVATE KEY") }
	up := func(begin bool) string { return spelled(strings.ToUpper, begin, "RSA PRIVATE KEY") }
	one := pumpBody("ONE", 3)
	filler := strings.Repeat("a plain progress line of the worker, which keeps the window busy.\n", 1100) // over 64 KiB
	for _, c := range []struct {
		name, in string
		blank    int    // lines of the log that pump writes as [REDACTED]: the key's
		last     string // the last line of the log, which a key with no end in the tail would take
	}{
		{"a lower-case key, then text", "before\n" + lo(true) + "\n" + one + lo(false) + "\nafter\n", 5, "after\n"},
		{"an upper-case BEGIN closed by a lower-case END, then text", "before\n" + up(true) + "\n" + one + lo(false) + "\nafter one\nafter two\n", 5, "after two\n"},
		{"a lower-case BEGIN closed by an upper-case END, then text", "before\n" + lo(true) + "\n" + one + up(false) + "\nafter one\nafter two\n", 5, "after two\n"},
		{"a lower-case key, then 64 KiB of text", "before\n" + lo(true) + "\n" + one + lo(false) + "\n" + filler + "after\n", 5, "after\n"},
		{"64 KiB of text, then a lower-case key and text", filler + lo(true) + "\n" + one + lo(false) + "\nafter\n", 5, "after\n"},
		{"a lower-case key that never ends", "before\n" + lo(true) + "\n" + one, 4, "[REDACTED]\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			log := pumpLog(t, c.in)
			if n := pumpLeaked(log); n != 0 {
				t.Fatalf("%d key lines in worker.log:\n%s", n, pumpShow(log))
			}
			if got := strings.Count(log, "[REDACTED]\n"); got != c.blank {
				t.Fatalf("%d [REDACTED] lines in worker.log, want %d:\n%.400s", got, c.blank, pumpShow(log))
			}
			if tail := LogTail(log, false, len(log)+64); tail != log {
				t.Errorf("the tail of the whole log is not the log:\n%.300s", pumpShow(tail))
			}
			for _, w := range []int{40, 200, 1000, 70000} { // a window that starts inside the key, and one that holds the filler
				if w >= len(log) {
					continue
				}
				tail := LogTail(log[len(log)-w:], true, 16<<10)
				if n := pumpLeaked(tail); n != 0 || strings.Contains(tail, "-----") {
					t.Errorf("last %d bytes: %d key lines, or an armor line, in the retry capsule's tail:\n%.300s", w, n, pumpShow(tail))
				}
				if !strings.HasSuffix(tail, c.last) {
					t.Errorf("last %d bytes: the end of the log is gone from the tail, which ends %q", w, pumpShow(tail[max(0, len(tail)-60):]))
				}
			}
		})
	}
}

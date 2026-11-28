package worker

import (
	"strings"
	"testing"
)

// A key's armor line is found anywhere in a line, not only at its start. A log line that quotes
// one in prose ("the parser met <armor> in its input") opens a block as the armor line itself
// would: the whole line is replaced, and so is everything after it up to the block's END line or,
// when the tail has none, to the end of the tail. That over-redacts the lines that follow a quoted
// armor line, and it is intended: nothing tells a quoted armor line from a real one, and a key
// that stays costs more than log lines that go. An END line quoted in prose is the same rule read
// the other way: the tail is taken to start inside a key, and goes up to that line.
func TestLogTailInlineArmorLineStripsToTheEndOfTheTail(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]\n"
	om := OmittedMarker + "\n"
	more := strings.Repeat("log line 0123456789\n", 100) // 2000 bytes of log after the armor line
	for _, sp := range []struct {
		name string
		f    func(string) string
	}{
		{"upper case", strings.ToUpper},
		{"lower case", strings.ToLower},
	} {
		for _, label := range []string{"RSA PRIVATE KEY", "PRIVATE KEY", "PGP PRIVATE KEY BLOCK", "PGP SECRET KEY BLOCK"} {
			b, e := spelled(sp.f, true, label), spelled(sp.f, false, label)
			quote := func(armor string) string { return "error: the parser met " + armor + " in its input and stopped\n" }
			for _, c := range []struct {
				shape, in string
				cut       bool
				want      string
			}{
				{"BEGIN, no END: the rest of the tail goes", "build started\n" + quote(b) + more, false, "build started\n" + key},
				{"BEGIN as the first line", quote(b) + more, false, key},
				{"BEGIN in a cut window", "partial\nbuild started\n" + quote(b) + more, true, om + "build started\n" + key},
				{"BEGIN, then its END: what follows the END stays", "build started\n" + quote(b) + "two\nthree\n" + e + "\nafter the key\n", false, "build started\n" + key + "after the key\n"},
				{"the END is quoted too: its line goes with it", "build started\n" + quote(b) + "two\n" + quote(e) + "after the key\n", false, "build started\n" + key + "after the key\n"},
				{"END alone: everything before it goes", "build started\n" + quote(e) + "after\n", false, key + "after\n"},
			} {
				got := LogTail(c.in, c.cut, 16<<10)
				if got != c.want {
					t.Errorf("%s, %q, %s: got %.200q, want %.200q", sp.name, label, c.shape, got, c.want)
				}
			}
		}
	}
}

// A signature, a message, a public key or a certificate is no private key: LogTail leaves it to
// Redact, which replaces its BEGIN line (upper case only, the whole line) as it does for any
// armor. The headers, the body, the checksum line and the END line stay, in every spelling the
// key rules accept for a private key, and a private key right after it is still stripped.
func TestLogTailLeavesOtherArmorBlocks(t *testing.T) {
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
		for _, label := range []string{"PGP PUBLIC KEY BLOCK", "PGP  PUBLIC  KEY  BLOCK ", "PGP SIGNATURE", "PGP MESSAGE", "PGP MESSAGE, PART 1/2", "PGP SIGNED MESSAGE", "PUBLIC KEY", "CERTIFICATE"} {
			b, e := spelled(sp.f, true, label), spelled(sp.f, false, label)
			first := b
			if strings.HasPrefix(b, "-----BE"+"GIN") {
				first = "[REDACTED]"
			}
			blk := b + "\n" + pgpHeaders + "\n" + body + "=Zz9Y\n" + e + "\n"
			was := first + "\n" + pgpHeaders + "\n" + body + "=Zz9Y\n" + e + "\n" // after LogTail: only an upper case BEGIN line is gone
			for _, c := range []struct {
				shape, in string
				cut       bool
				want      string
			}{
				{"uncut", "build started\n" + blk + "after\n", false, "build started\n" + was + "after\n"},
				{"cut window", "partial\nbuild started\n" + blk + "after\n", true, om + "build started\n" + was + "after\n"},
				{"before a private key", "build started\n" + blk + pgpKey("", 2, true) + "after\n", false, "build started\n" + was + key + "after\n"},
				{"after a private key", "build started\n" + pgpKey("", 2, true) + blk + "after\n", false, "build started\n" + key + was + "after\n"},
			} {
				got := LogTail(c.in, c.cut, 16<<10)
				if got != c.want {
					t.Errorf("%s, %q, %s: got %.200q, want %.200q", sp.name, label, c.shape, got, c.want)
				}
			}
		}
	}
}

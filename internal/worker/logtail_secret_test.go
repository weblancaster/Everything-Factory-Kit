package worker

import (
	"strings"
	"testing"
)

// PGP 2.x names the armor of a private key block SECRET, not PRIVATE. RFC 4880 section 15: "When
// exporting a private key, PGP 2.x generates the header BEGIN PGP SECRET KEY BLOCK instead of
// BEGIN PGP PRIVATE KEY BLOCK". The tests below build such blocks with pgpArmor (halves, so that
// no whole armor line sits in this file); every key is synthetic.

// pgpSecretKey is pgpKey with the PGP 2.x label: a whole synthetic key block, the armor lines
// around the headers (as given, then the blank line), n body lines and the checksum line when sum
// is set.
func pgpSecretKey(headers string, n int, sum bool) string {
	s := pgpArmor(true, "SECRET") + "\n" + headers + "\n" + strings.Repeat(pgpLine, n)
	if sum {
		s += pgpSum
	}
	return s + pgpArmor(false, "SECRET") + "\n"
}

// keyLeft lists what of the synthetic key survives in got, in any letter case: a body line, the
// checksum line, an armor header, or an armor line of any kind.
func keyLeft(got string) []string {
	low := strings.ToLower(got)
	var left []string
	for _, s := range []string{"syntheticpgpkeybody", "=ab1c", "version: gnupg", "comment: synthetic", "-----begin", "-----end"} {
		if strings.Contains(low, s) {
			left = append(left, s)
		}
	}
	return left
}

// A PGP 2.x SECRET KEY BLOCK is replaced as a block, as a PRIVATE one is: complete, never ended
// (to the end of the text), ended before it began (from the start of the text), or a body whose
// BEGIN line lies before the window. The armor headers, the checksum line and the END line go with
// it, and exactly one [REDACTED PRIVATE KEY] line stands for each block.
func TestLogTailStripsPGPSecretKeyBlocks(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]\n"
	om := OmittedMarker + "\n"
	b, e := pgpArmor(true, "SECRET")+"\n", pgpArmor(false, "SECRET")+"\n"
	body := strings.Repeat(pgpLine, 3)
	several := "Comment: 8F17 7771 18A3 3DDA 9BA4  8E62 AACB 3243 6300 52D9\nComment: Alice <alice@example.org>\nComment: Bob <bob@example.org>\n"
	for _, c := range []struct {
		name, in string
		cut      bool
		want     string
		keys     int
	}{
		{"complete, headers and checksum", "before\n" + b + pgpHeaders + "\n" + body + pgpSum + e + "after\n", false, "before\n" + key + "after\n", 1},
		{"complete, no headers", "before\n" + b + "\n" + body + pgpSum + e + "after\n", false, "before\n" + key + "after\n", 1},
		{"complete, no checksum", "before\n" + b + "\n" + body + e + "after\n", false, "before\n" + key + "after\n", 1},
		{"complete, one header per user id", "before\n" + b + several + "\n" + body + pgpSum + e + "after\n", false, "before\n" + key + "after\n", 1},
		{"two blocks", "before\n" + pgpSecretKey(pgpHeaders, 3, true) + "between\n" + pgpSecretKey("", 2, false) + "after\n", false, "before\n" + key + "between\n" + key + "after\n", 2},
		{"next to a PRIVATE block and a PEM key", pgpKey(pgpHeaders, 2, true) + pgpSecretKey("", 2, true) + armor(true, "RSA ") + "\nMIIEowIBAAKCAQEA\n" + armor(false, "RSA ") + "\nafter\n", false, key + key + key + "after\n", 3},
		{"flattened onto one line", "a\n{\"k\":\"" + pgpArmor(true, "SECRET") + "\\nVersion: x\\n\\nSYNTHETICPGPKEYBODY\\n=Ab1C\\n" + pgpArmor(false, "SECRET") + "\\n\"}\nafter\n", false, "a\n" + key + "after\n", 1},
		{"BEGIN without END", "x\n" + b + pgpHeaders + "\n" + body, false, "x\n" + key, 1},
		{"BEGIN without END, cut window", "partial\nx\n" + b + pgpHeaders + "\n" + body, true, om + "x\n" + key, 1},
		{"END without BEGIN", "ial line\n" + body + pgpSum + e + "after\n", true, om + key + "after\n", 1},
		{"END without BEGIN, the window starts in the headers", "ial\nComment: synthetic test key\n\n" + body + pgpSum + e + "after\n", true, om + key + "after\n", 1},
		{"END without BEGIN, then a whole block", "ial line\n" + body + pgpSum + e + "between\n" + pgpSecretKey(pgpHeaders, 2, true) + "after\n", true, om + key + "between\n" + key + "after\n", 2},
		// The leading-body rule reads no armor line: the BEGIN line lies before the window, so
		// the label of the key does not matter to it.
		{"leading body, no END in the window", "partial\n" + body + pgpSum + "build failed\n", true, om + key + "build failed\n", 1},
		{"leading headers and body, no END in the window", "partial\n" + pgpHeaders + "\n" + body + "next it\n", true, om + key + "next it\n", 1},
	} {
		got := LogTail(c.in, c.cut, 16<<10)
		if got != c.want {
			t.Errorf("%s: got %.200q, want %.200q", c.name, got, c.want)
		}
		if left := keyLeft(got); len(left) > 0 {
			t.Errorf("%s: survives in the tail: %q", c.name, left)
		}
		if n := strings.Count(got, "[REDACTED PRIVATE KEY]"); n != c.keys {
			t.Errorf("%s: %d [REDACTED PRIVATE KEY] lines, want %d", c.name, n, c.keys)
		}
	}
}

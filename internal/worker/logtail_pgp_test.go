package worker

import (
	"strings"
	"testing"
)

// pgpArmor builds the BEGIN or END line of a PGP key block (kind "PRIVATE" or "PUBLIC") from
// halves, so that no whole armor line sits in this file.
func pgpArmor(begin bool, kind string) string {
	w := "-----BE" + "GIN PGP "
	if !begin {
		w = "-----EN" + "D PGP "
	}
	return w + kind + " KEY BLOCK-----"
}

// The synthetic key the PGP tests use; none of it is a real key. A body line is 64 characters of
// the base64 alphabet, the checksum line is "=" and four more (the CRC-24 that RFC 9580 made
// optional), and the armor headers are "Key: value" lines that a blank line ends.
const (
	pgpLine    = "SYNTHETICPGPKEYBODY0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHI\n"
	pgpSum     = "=Ab1C\n"
	pgpHeaders = "Version: GnuPG v2\nComment: synthetic test key\n"
)

// pgpKey is a whole synthetic private key block: the armor lines around the headers (as given,
// then the blank line), n body lines and the checksum line when sum is set.
func pgpKey(headers string, n int, sum bool) string {
	s := pgpArmor(true, "PRIVATE") + "\n" + headers + "\n" + strings.Repeat(pgpLine, n)
	if sum {
		s += pgpSum
	}
	return s + pgpArmor(false, "PRIVATE") + "\n"
}

// noPGPLeft fails when any part of the synthetic key survives in got: a body line, the checksum
// line, an armor header or an armor line.
func noPGPLeft(t *testing.T, name, got string) {
	t.Helper()
	var left []string
	for _, s := range []string{"SYNTHETICPGPKEYBODY", "=Ab1C", "Version: GnuPG", "Comment: synthetic", "PGP PRIVATE KEY BLOCK"} {
		if strings.Contains(got, s) {
			left = append(left, s)
		}
	}
	if len(left) > 0 {
		t.Errorf("%s: survives in the tail: %q", name, left)
	}
}

// An armored PGP private key is replaced as a block, as a PEM one is: complete, never ended
// (to the end of the text), or ended before it began (from the start of the text). The armor
// headers and the checksum line go with it, and the END line too. Exactly one
// [REDACTED PRIVATE KEY] line stands for each block.
func TestLogTailStripsPGPPrivateKeyBlocks(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]\n"
	om := OmittedMarker + "\n"
	b, e := pgpArmor(true, "PRIVATE")+"\n", pgpArmor(false, "PRIVATE")+"\n"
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
		{"two blocks", "before\n" + pgpKey(pgpHeaders, 3, true) + "between\n" + pgpKey("", 2, false) + "after\n", false, "before\n" + key + "between\n" + key + "after\n", 2},
		{"next to a PEM key", armor(true, "RSA ") + "\nMIIEowIBAAKCAQEA\n" + armor(false, "RSA ") + "\n" + pgpKey("", 2, true) + "after\n", false, key + key + "after\n", 2},
		{"flattened onto one line", "a\n{\"k\":\"" + pgpArmor(true, "PRIVATE") + "\\nVersion: x\\n\\nSYNTHETICPGPKEYBODY\\n=Ab1C\\n" + pgpArmor(false, "PRIVATE") + "\\n\"}\nafter\n", false, "a\n" + key + "after\n", 1},
		{"BEGIN without END", "x\n" + b + pgpHeaders + "\n" + body, false, "x\n" + key, 1},
		{"BEGIN without END, cut window", "partial\nx\n" + b + pgpHeaders + "\n" + body, true, om + "x\n" + key, 1},
		{"END without BEGIN", "ial line\n" + body + pgpSum + e + "after\n", true, om + key + "after\n", 1},
		{"END without BEGIN, the window starts in the headers", "ial\nComment: synthetic test key\n\n" + body + pgpSum + e + "after\n", true, om + key + "after\n", 1},
		{"END without BEGIN, then a whole block", "ial line\n" + body + pgpSum + e + "between\n" + pgpKey(pgpHeaders, 2, true) + "after\n", true, om + key + "between\n" + key + "after\n", 2},
	} {
		got := LogTail(c.in, c.cut, 16<<10)
		if got != c.want {
			t.Errorf("%s: got %.200q, want %.200q", c.name, got, c.want)
		}
		noPGPLeft(t, c.name, got)
		if n := strings.Count(got, "[REDACTED PRIVATE KEY]"); n != c.keys {
			t.Errorf("%s: %d [REDACTED PRIVATE KEY] lines, want %d", c.name, n, c.keys)
		}
	}
}

// A PGP PUBLIC KEY BLOCK is not a private key: LogTail leaves it as it was before PGP private
// keys were covered. Redact replaces its BEGIN line, as it does for any armor, and nothing else
// changes: the body, the checksum line and the END line stay.
func TestLogTailLeavesPGPPublicKeyBlock(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]\n"
	om := OmittedMarker + "\n"
	pb, pe := pgpArmor(true, "PUBLIC")+"\n", pgpArmor(false, "PUBLIC")+"\n"
	body := strings.Repeat(pgpLine, 3)
	blk := pb + "\n" + body + "=Zz9Y\n" + pe
	was := "[REDACTED]\n\n" + body + "=Zz9Y\n" + pe // the block after LogTail: only its BEGIN line is gone
	for _, c := range []struct {
		name, in string
		cut      bool
		want     string
	}{
		{"uncut", "build started\n" + blk + "after\n", false, "build started\n" + was + "after\n"},
		{"cut window", "partial\nbuild started\n" + blk + "after\n", true, om + "build started\n" + was + "after\n"},
		{"headers, one more block", "build started\n" + pb + pgpHeaders + "\n" + body + pe + "after\n", false, "build started\n[REDACTED]\n" + pgpHeaders + "\n" + body + pe + "after\n"},
		{"next to a private key", "build started\n" + blk + pgpKey("", 2, true) + "after\n", false, "build started\n" + was + key + "after\n"},
	} {
		if got := LogTail(c.in, c.cut, 16<<10); got != c.want {
			t.Errorf("%s: got %.200q, want %.200q", c.name, got, c.want)
		}
	}
}

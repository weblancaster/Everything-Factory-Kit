package worker

import (
	"strings"
	"testing"
)

// A cut window can start inside a PGP key whose BEGIN line lies before it, with no END in the
// window. What it opens with is dropped as one [REDACTED PRIVATE KEY] line, as for a PEM key:
// the body lines, the checksum line (base64 alphabet and "="), and the armor headers and blank
// line that come before the body when the window starts in them. Nothing after them goes.
func TestLogTailStripsLeadingPGPKeyBody(t *testing.T) {
	key := "[REDACTED PRIVATE KEY]\n"
	om := OmittedMarker + "\n"
	hdr := pgpHeaders + "\n"
	body := strings.Repeat(pgpLine, 3)
	for _, c := range []struct{ name, in, want string }{
		{"headers, body", "partial\n" + hdr + body, om + key},
		{"headers, body, checksum, then the log goes on", "partial\n" + hdr + body + pgpSum + "build failed\nnext\n", om + key + "build failed\nnext\n"},
		{"body, checksum, then the log goes on", "partial\n" + body + pgpSum + "build failed\n", om + key + "build failed\n"},
		{"one header", "partial\nComment: synthetic\n\n" + body + "next it\n", om + key + "next it\n"},
		{"one header per user id", "partial\n" + strings.Repeat("Comment: 8F17 7771 18A3 3DDA\n", 5) + "\n" + body + "next it\n", om + key + "next it\n"},
		{"every key the RFC names", "partial\nVersion: GnuPG v2\nComment: c\nHash: SHA256\nCharset: UTF-8\nMessageID: abc\n\n" + body + "next it\n", om + key + "next it\n"},
		{"a key the RFC does not name", "partial\nX-Foo_bar: baz\n\n" + body + "next it\n", om + key + "next it\n"},
		{"a key that starts with a digit", "partial\n1Version: x\n\n" + body + "next it\n", om + key + "next it\n"},
		{"a key of words and punctuation", "partial\nHash (legacy): SHA1\nSome Key.Name/x: v\n\n" + body + "next it\n", om + key + "next it\n"},
		{"a colon that ends the line, no value", "partial\nComment:\n\n" + body + "next it\n", om + key + "next it\n"},
		{"the two header lines of an encrypted PEM key", "partial\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF\n\n" + body + "next it\n", om + key + "next it\n"},
		{"an empty value", "partial\nComment: \n\n" + body + "next it\n", om + key + "next it\n"},
		{"indented", "partial\n  Version: GnuPG v2\n  \n  " + strings.TrimSuffix(pgpLine, "\n") + "\n" + pgpLine + "next it\n", om + key + "next it\n"},
		{"two blank lines", "partial\n" + hdr + "\n" + body + "next it\n", om + key + "next it\n"},
		{"escapes around the lines", "partial\n\x1b[31mVersion: GnuPG v2\x1b[0m\n\n" + body + "next it\n", om + key + "next it\n"},
		{"followed by another key", "partial\n" + hdr + body + pgpKey(pgpHeaders, 3, true) + "build failed\n", om + key + key + "build failed\n"},
		{"window all headers and body", "partial\n" + hdr + strings.Repeat(pgpLine, 200) + "build failed\n", om + key + "build failed\n"},
		{"the cap cuts into the body", "partial\n" + hdr + strings.Repeat(pgpLine, 2000) + "build failed\n", om + key + "build failed\n"},
		// What is kept, as for a PEM body.
		{"headers and a lone short line stay", "partial\nVersion: GnuPG v2\n\nAAAA\nnext it\n", om + "Version: GnuPG v2\n\nAAAA\nnext it\n"},
		{"headers with nothing after them stay", "partial\nVersion: GnuPG v2\n\nnext it\n", om + "Version: GnuPG v2\n\nnext it\n"},
		{"headers at the end stay", "partial\nVersion: GnuPG v2\n\n", om + "Version: GnuPG v2\n\n"},
		{"no blank line, no armor", "partial\nVersion: 1.2\n" + body + "next it\n", om + "Version: 1.2\n" + body + "next it\n"},
		{"text before the headers ends the rule", "partial\nbuild started\n" + hdr + body, om + "build started\n" + hdr + body},
		{"a colon without a space is not a header", "partial\nVersion:1.2\n\n" + body, om + "Version:1.2\n\n" + body},
		{"a line with no colon is no header", "partial\nno colon in this line\n\n" + body, om + "no colon in this line\n\n" + body},
		{"a time is no header", "partial\n12:00: build started\n\n" + body, om + "12:00: build started\n\n" + body},
		{"a header with no key", "partial\n: x\n\n" + body, om + ": x\n\n" + body},
	} {
		if got := LogTail(c.in, true, 16<<10); got != c.want {
			t.Errorf("%s: %q -> %.300q, want %.300q", c.name, c.in[:min(len(c.in), 80)], got, c.want)
		}
	}
	// A log read from its first byte has no key that began before it: what it opens with is kept,
	// armor headers included, with or without a key further on.
	in := hdr + body + "after\n"
	if got := LogTail(in, false, 16<<10); got != in {
		t.Errorf("uncut log: %q", got)
	}
	if got := LogTail(hdr+body+pgpKey(pgpHeaders, 2, true)+"after\n", false, 16<<10); got != hdr+body+key+"after\n" {
		t.Errorf("uncut log with a key: %q", got)
	}
	// Not even when it is over the cap: the tail it keeps opens with the lines it opens with.
	if got := LogTail(hdr+strings.Repeat(pgpLine, 1000), false, 16<<10); !strings.HasPrefix(got, om) || strings.Contains(got, key) {
		t.Errorf("uncut log over the cap: %.120q", got)
	}
}

// Every shape of what a cut window opens with: no armor headers, one, or several, then n lines of
// w characters each. Only one line of fewer than 16 characters stays (the headers with it);
// everything else is the end of a key, and nothing after it goes with it.
func TestLogTailLeadingArmorRun(t *testing.T) {
	om := OmittedMarker + "\n"
	for _, h := range []string{"", "Version: GnuPG v2\n\n", "Comment: a\nComment: b\n\n", "Comment: a\n\n\n"} {
		for n := 1; n <= 6; n++ {
			for _, w := range []int{1, 3, 4, 15, 16, 17, 64, 76, 200, 5000} {
				var run strings.Builder
				for i := 0; i < n; i++ {
					run.WriteString(strings.Repeat(string(rune('A'+i)), w) + "\n")
				}
				want := om + "[REDACTED PRIVATE KEY]\nnext it\n"
				if n == 1 && w < 16 {
					want = om + h + run.String() + "next it\n"
				}
				if got := LogTail("partial\n"+h+run.String()+"next it\n", true, 16<<10); got != want {
					t.Errorf("headers %q, %d lines of %d: got %.60q, want %.60q", h, n, w, got, want)
				}
			}
		}
	}
}

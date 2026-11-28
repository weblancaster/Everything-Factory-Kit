package worker

import (
	"strings"
	"testing"
)

// A cut window can start inside a key whose BEGIN line lies before it, with no END in the window
// either (a key longer than the window, or one that never ends). The base64 lines such a window
// opens with are dropped as one [REDACTED PRIVATE KEY] line, and nothing after them is. The BEGIN
// and END lines are built from halves so that no whole armor line sits in this file.
func TestLogTailStripsLeadingKeyBody(t *testing.T) {
	begin := "-----BE" + "GIN OPENSSH PRIVATE KEY-----\n"
	end := "-----EN" + "D OPENSSH PRIVATE KEY-----\n"
	const body = "SENSITIVEKEYBODY0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\n"
	const key = "[REDACTED PRIVATE KEY]\n"
	om := OmittedMarker + "\n"
	a := func(n int) string { return strings.Repeat("a", n) + "\n" }
	for _, c := range []struct{ name, in, want string }{
		{"window is all body", "partial\n" + strings.Repeat(body, 2000), om + key},
		{"body, then the log goes on", "partial\n" + body + body + "build failed\nnext\n", om + key + "build failed\nnext\n"},
		{"a short last body line belongs to the run", "partial\n" + body + body + "QUJDREVGRw==\nafter it\n", om + key + "after it\n"},
		{"so do the short base64 lines after it", "partial\n" + body + body + "after\nnext\nnext it\n", om + key + "next it\n"},
		{"and short lines before and inside it", "partial\nAAAA\n" + body + "QUJD\n" + body + "build failed\n", om + key + "build failed\n"},
		{"indented, double spaced", "partial\n  " + body + "\n  " + body + "\nbuild failed\n", om + key + "build failed\n"},
		{"escapes around the lines", "partial\n\x1b[31m" + strings.TrimSuffix(body, "\n") + "\x1b[0m\n" + body + "build failed\n", om + key + "build failed\n"},
		{"followed by another key", "partial\n" + body + begin + body + end + "build failed\n", om + key + key + "build failed\n"},
		{"plain text is kept", "partial\nbuild started\nstep 1\n", om + "build started\nstep 1\n"},
		// The one thing a run can be and still stay: a single line shorter than 16 characters, as
		// the plan's TestLogTailCutWindow has it ("whole"). Two lines, or 16 characters, are a key.
		{"a lone short word is not a key", "partial\nwhole\nnext it\n", om + "whole\nnext it\n"},
		{"15 characters in one line are not either", "partial\n" + a(15) + "next it\n", om + a(15) + "next it\n"},
		{"two short lines are", "partial\nAAAA\nAAAA\nnext it\n", om + key + "next it\n"},
		{"two short words are", "partial\nok\ndone\nnext it\n", om + key + "next it\n"},
		{"text before the body ends the run", "partial\nbuild started\n" + body, om + "build started\n" + body},
		{"16 characters open one", "partial\n" + a(16) + "next it\n", om + key + "next it\n"},
		{"128 characters are still body", "partial\n" + a(128) + "next it\n", om + key + "next it\n"},
		{"a line with a space is not base64", "partial\n" + strings.Repeat("a", 200) + " b\n", om + strings.Repeat("a", 200) + " b\n"},
		// The width of a line does not matter: wrapped at 64 columns or not wrapped at all, it is
		// still the end of the key. One line of 70000 characters included.
		{"129 characters are body too", "partial\n" + a(129) + "next it\n", om + key + "next it\n"},
		{"a wide line is body", "partial\n" + body + a(200) + "next it\n", om + key + "next it\n"},
		{"a wide line after a partial one", strings.Repeat("A", 63000) + "\n" + strings.Repeat("B", 1024) + "\nbuild failed\n", om + key + "build failed\n"},
		{"one very long line", strings.Repeat("A", 70000), om + key},
		{"one very long line and its newline", strings.Repeat("A", 70000) + "\n", om + key},
		{"wide lines to the end of the window", "partial\n" + a(200) + a(300) + a(5), om + key},
		// The final cap can land right before a short line with more body after it.
		{"the cap lands before a short line", "x\n" + strings.Repeat("A", 49175) + "\nAAAA\n" + strings.Repeat("B", 16354), om + key},
		// A body wrapped at 4 columns is a body too.
		{"a body wrapped at 4 columns", "x\n" + strings.Repeat("AAAA\n", 13107), om + key},
		{"the cap lands before two short lines", "x\n" + strings.Repeat("A", 49175) + "\nAAAA\nAAAA\nbuild failed\n" + strings.Repeat("!", 16336), om + "build failed\n" + strings.Repeat("!", 16336)},
		// The rule reads the kept text, after the cap: the cap cuts into the body, the rest goes.
		{"the cap cuts into the body", "partial\n" + strings.Repeat(body, 600) + "build failed\n", om + key + "build failed\n"},
	} {
		if got := LogTail(c.in, true, 16<<10); got != c.want {
			t.Errorf("%s: %q -> %q", c.name, c.in[:min(len(c.in), 120)], got[:min(len(got), 200)])
		}
	}
	// A log read from its first byte has no key that began before it: its opening base64 lines are
	// kept, with or without a key further on.
	if got := LogTail(body+body+"after\n", false, 16<<10); got != body+body+"after\n" {
		t.Errorf("uncut log: %q", got)
	}
	if got := LogTail(body+body+begin+body+end+"after\n", false, 16<<10); got != body+body+key+"after\n" {
		t.Errorf("uncut log with a key: %q", got)
	}
	// Not even when it is over the cap: the tail it keeps opens with the lines it opens with.
	if got := LogTail(strings.Repeat(body, 1000), false, 16<<10); !strings.HasPrefix(got, om+body) || strings.Contains(got, key) {
		t.Errorf("uncut log over the cap: %.120q", got)
	}
}

// The redacted line is longer than the short run it can replace: the result still fits maxBytes.
func TestLogTailKeyBodyLineStaysWithinMaxBytes(t *testing.T) {
	const max = 100                                     // 75 bytes of text fit behind the marker
	text := strings.Repeat("a b\n", 14) + "c\n"         // 58 bytes
	in := "x\n" + strings.Repeat("A", 16) + "\n" + text // 17 + 58 = 75 bytes kept, then 23 + 58 = 81
	if got := LogTail(in, true, max); len(got) > max || strings.Contains(got, "AAAA") || !strings.HasSuffix(got, "c\n") {
		t.Errorf("%d bytes: %q", len(got), got)
	}
}

// Every shape of a leading base64 run: n lines of w characters each. Only one line of fewer than 16
// characters stays (a word like "whole"); everything else is the end of a key, and nothing after
// the run goes with it.
func TestLogTailLeadingBase64Run(t *testing.T) {
	om := OmittedMarker + "\n"
	for n := 1; n <= 6; n++ {
		for _, w := range []int{1, 3, 4, 15, 16, 17, 64, 76, 200, 5000} {
			var run strings.Builder
			for i := 0; i < n; i++ {
				run.WriteString(strings.Repeat(string(rune('A'+i)), w) + "\n")
			}
			want := om + "[REDACTED PRIVATE KEY]\nnext it\n"
			if n == 1 && w < 16 {
				want = om + run.String() + "next it\n"
			}
			if got := LogTail("partial\n"+run.String()+"next it\n", true, 16<<10); got != want {
				t.Errorf("%d lines of %d: got %.60q, want %.60q", n, w, got, want)
			}
		}
	}
}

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
		{"a short last body line belongs to the run", "partial\n" + body + body + "QUJDREVGRw==\nafter\n", om + key + "after\n"},
		{"a short line after the run is taken for the last", "partial\n" + body + body + "after\nnext\n", om + key + "next\n"},
		{"indented, double spaced", "partial\n  " + body + "\n  " + body + "\nbuild failed\n", om + key + "build failed\n"},
		{"escapes around the lines", "partial\n\x1b[31m" + strings.TrimSuffix(body, "\n") + "\x1b[0m\n" + body + "build failed\n", om + key + "build failed\n"},
		{"followed by another key", "partial\n" + body + begin + body + end + "build failed\n", om + key + key + "build failed\n"},
		{"plain text is kept", "partial\nbuild started\nstep 1\n", om + "build started\nstep 1\n"},
		{"short words are not a key", "partial\nok\ndone\nPASS\n", om + "ok\ndone\nPASS\n"},
		{"text before the body ends the run", "partial\nbuild started\n" + body, om + "build started\n" + body},
		{"15 characters are too few to open a run", "partial\n" + a(15) + "next it\n", om + a(15) + "next it\n"},
		{"16 characters open one", "partial\n" + a(16) + "next it\n", om + key + "next it\n"},
		{"128 characters are still body", "partial\n" + a(128) + "next it\n", om + key + "next it\n"},
		{"129 are not", "partial\n" + a(129) + "next it\n", om + a(129) + "next it\n"},
		{"a wider line ends the run", "partial\n" + body + a(200) + "next it\n", om + key + a(200) + "next it\n"},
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
}

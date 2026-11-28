package worker

import (
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

// A short log comes back whole: escapes and controls stripped, secrets redacted, no marker.
func TestLogTailShortLog(t *testing.T) {
	in := "\x1b[32mstep 1\x1b[0m\r\ntoken=ghp_" + strings.Repeat("a", 30) + "\nMARKER-LOG\n"
	if got := LogTail(in, false, 16<<10); got != "step 1\ntoken=[REDACTED]\nMARKER-LOG\n" {
		t.Fatalf("%q", got)
	}
}

// A log over the cap keeps its newest whole lines within the cap, after the marker line.
func TestLogTailCapsAtLineBoundary(t *testing.T) {
	var in strings.Builder
	for i := 1; i <= 3000; i++ {
		fmt.Fprintf(&in, "log line %05d\n", i) // 15 bytes
	}
	got := LogTail(in.String(), false, 16<<10)
	lines := strings.Split(strings.TrimSuffix(got, "\n"), "\n")
	if len(got) > 16<<10 || lines[0] != "[earlier output omitted]" || lines[1] != "log line 01911" || lines[len(lines)-1] != "log line 03000" {
		t.Fatalf("%d bytes, %q %q %q", len(got), lines[0], lines[1], lines[len(lines)-1])
	}
}

// A window read from the middle of the log (cut) drops its partial first line and says so.
func TestLogTailCutWindow(t *testing.T) {
	if got := LogTail("ial line\nwhole\n", true, 16<<10); got != "[earlier output omitted]\nwhole\n" {
		t.Fatalf("%q", got)
	}
	for _, in := range []string{"", "\x1b[0m\n \n"} {
		if got := LogTail(in, false, 16<<10); got != "" {
			t.Fatalf("%q -> %q", in, got)
		}
	}
}

// A cut window whose text fits maxBytes only without the marker is still cut so that marker and
// text together stay within maxBytes.
func TestLogTailCutWindowCountsMarker(t *testing.T) {
	body := strings.Repeat("z", 1378) + "\n" + strings.Repeat("log line 01234\n", 1000) // 16379 = maxBytes-5
	got := LogTail("partial\n"+body, true, 16<<10)
	lines := strings.Split(strings.TrimSuffix(got, "\n"), "\n")
	if len(body) != 16<<10-5 || len(got) > 16<<10 || lines[0] != OmittedMarker || lines[1] != "log line 01234" || len(lines) != 1001 {
		t.Fatalf("%d bytes, %d lines, %q %q", len(got), len(lines), lines[0], lines[1])
	}
}

// A final line longer than maxBytes is not lost: its end is kept behind the marker, within maxBytes.
func TestLogTailLongLastLine(t *testing.T) {
	if got := LogTail(strings.Repeat("x", 20<<10)+"\n", false, 16<<10); got != OmittedMarker+"\n"+strings.Repeat("x", 16<<10-len(OmittedMarker)-2)+"\n" {
		t.Fatalf("%d bytes %.40q", len(got), got)
	}
	// A 64 KiB window with no newline at all (cut by the reader) keeps its end from a rune boundary.
	got := LogTail(strings.Repeat("é", 32<<10), true, 16<<10)
	if len(got) > 16<<10 || len(got) < 16<<10-2 || !strings.HasPrefix(got, OmittedMarker+"\né") || !utf8.ValidString(got) {
		t.Fatalf("%d bytes %.40q", len(got), got)
	}
}

// A private key written straight into worker.log is replaced as a whole block, whether it is
// complete, never ends, or began before the window.
func TestLogTailStripsPrivateKeys(t *testing.T) {
	key := "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nQUJDREVGRw==\n-----END OPENSSH PRIVATE KEY-----\n"
	for _, c := range []struct {
		in   string
		cut  bool
		want string
	}{
		{"before\n" + key + "after\n", false, "before\n[REDACTED PRIVATE KEY]\nafter\n"},
		{"x\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nAAAAbody\n", false, "x\n[REDACTED PRIVATE KEY]\n"},
		{"IIEow partial\nAAAAbody\n-----END RSA PRIVATE KEY-----\nafter\n", true, OmittedMarker + "\n[REDACTED PRIVATE KEY]\nafter\n"},
	} {
		if got := LogTail(c.in, c.cut, 16<<10); got != c.want {
			t.Fatalf("%q -> %q", c.in, got)
		}
	}
}

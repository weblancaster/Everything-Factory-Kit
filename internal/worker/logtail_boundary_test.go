package worker

import (
	"fmt"
	"strings"
	"testing"
)

// When the cap falls exactly after a newline the first kept line is whole and stays; one byte
// less and the cut is inside a line, whose rest is dropped.
func TestLogTailCapAtLineStartKeepsTheLine(t *testing.T) {
	var in strings.Builder
	for i := 1; i <= 3000; i++ {
		fmt.Fprintf(&in, "log line %05d\n", i) // 15 bytes each, 45000 in all
	}
	for _, c := range []struct {
		budget int // bytes kept behind the marker line
		first  string
		lines  int // marker line included
	}{
		{15000, "log line 02001", 1001}, // 30000 = right after line 02000's newline
		{14999, "log line 02002", 1000}, // 30001: inside line 02001
	} {
		got := LogTail(in.String(), false, c.budget+len(OmittedMarker)+1)
		lines := strings.Split(strings.TrimSuffix(got, "\n"), "\n")
		if len(got) > c.budget+len(OmittedMarker)+1 || lines[0] != OmittedMarker || lines[1] != c.first || len(lines) != c.lines || lines[len(lines)-1] != "log line 03000" {
			t.Errorf("budget %d: %d bytes, %d lines, %q %q %q", c.budget, len(got), len(lines), lines[0], lines[1], lines[len(lines)-1])
		}
	}
}

// A cut window may be read one byte early: when that byte is a newline the window's first line
// is whole and stays; any other byte means the line was cut and its rest is dropped (when the
// window itself starts with a newline, the rest of the cut line is empty and the next line is
// whole).
func TestLogTailCutWindowStartingOnALine(t *testing.T) {
	om := OmittedMarker + "\n"
	for _, c := range []struct{ in, want string }{
		{"\nwhole line\nsecond line\n", om + "whole line\nsecond line\n"},
		{"x\nwhole line\nsecond line\n", om + "whole line\nsecond line\n"},
		{"xhole line\nsecond line\n", om + "second line\n"},
		{"\n \n", ""},
	} {
		if got := LogTail(c.in, true, 16<<10); got != c.want {
			t.Errorf("%q -> %q, want %q", c.in, got, c.want)
		}
	}
}

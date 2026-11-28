package cli

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// padLog returns a log of exactly size bytes: head, one line of control characters (LogTail drops
// them, so the line comes out empty), then tail.
func padLog(size int, head, tail string) string {
	return head + strings.Repeat("\x01", size-len(head)-len(tail)-1) + "\n" + tail
}

// The log is read from its last priorLogRead bytes plus the byte before them, which says whether
// the first of those lines is whole (that byte is a newline) or was cut. A log one byte over the
// window is read whole.
func TestPriorLogWindowStartsOnALine(t *testing.T) {
	om := worker.OmittedMarker + "\n"
	window := func(head string) string { return padLog(priorLogRead, head, "last line\n") }
	for _, c := range []struct{ name, log, want string }{
		{"cut right after a newline: the first line is whole", "older line\n" + window("first line\n"), om + "first line\n\nlast line\n"},
		{"cut inside a line: the rest of it is dropped", "older line\nfir" + window("st line\n"), om + "\nlast line\n"},
		{"one byte over the window: the whole log", padLog(priorLogRead+1, "first line\n", "last line\n"), "first line\n\nlast line\n"},
		{"two bytes over: the first is only context", padLog(priorLogRead+2, "first line\n", "last line\n"), om + "\nlast line\n"},
	} {
		if got := priorLog(factoryWithLog(t, c.log), "r1"); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

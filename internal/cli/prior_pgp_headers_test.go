package cli

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// A PGP key whose BEGIN line lies just before the read window: the window opens with the key's
// armor headers, a blank line and its body, and has no END. The body lines are padded with NUL
// bytes, which sanitising removes: what is left fits the 16 KiB tail whole, so the cap does not
// cut the headers away and the tail would open with them (a cap that cuts into the body leaves
// base64 lines only). The window starts either on the first header or inside it.
func TestPriorLogDropsPGPKeyHeadersAtTheWindowStart(t *testing.T) {
	line := pgpBodyLine[:40] + strings.Repeat("\x00", 216) + "\n" // 257 bytes, 41 of them left
	for _, c := range []struct {
		name  string
		extra int // bytes of the headers and body before the window's first byte, minus one
	}{
		{"the window starts on the first header", 0},
		{"the window starts inside the first header", 6},
	} {
		rest := pgpHeaders
		for len(rest)+len(line) <= priorLogRead+c.extra {
			rest += line
		}
		fill := priorLogRead + c.extra - len(rest)
		if fill < 1 {
			t.Fatalf("%s: no room for the last line: %d", c.name, fill)
		}
		rest += strings.Repeat("\x00", fill-1) + "\n"
		if len(rest) != priorLogRead+c.extra {
			t.Fatalf("%s: %d bytes after the BEGIN line, want %d", c.name, len(rest), priorLogRead+c.extra)
		}
		got := priorLog(factoryWithLog(t, "building\n"+pgpBegin()+rest), "r1")
		noPGPLeft(t, c.name, got)
		if want := worker.OmittedMarker + "\n[REDACTED PRIVATE KEY]\n"; got != want {
			t.Errorf("%s: %d bytes, %.120q, want %q", c.name, len(got), got, want)
		}
	}
}

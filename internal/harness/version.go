package harness

import (
	"bytes"
	"context"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

const versionMaxLen = 128

// versionTimeout bounds one probe (a variable so tests can shorten it).
var versionTimeout = 5 * time.Second

// versionExec runs `<bin> --version` and returns its stdout only (stderr is discarded: hermes
// writes a stale-gateway warning there). Replaced in tests.
var versionExec = func(ctx context.Context, bin string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, bin, "--version")
	var out bytes.Buffer
	cmd.Stdout = &out // Stderr stays nil: /dev/null
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	return out.Bytes(), err
}

type versionCall struct {
	done chan struct{}
	val  string
}

var (
	versionMu       sync.Mutex
	versionInflight = map[string]*versionCall{}
	versionJoined   atomic.Int64 // probes that shared another probe's exec (tests wait on it)
)

// Version returns the first non-empty stdout line of `<bin> --version`, sanitized and capped at
// 128 bytes. It returns "" on any failure or after 5s: a version probe never fails a claim.
// There is no result cache (a launcher-managed CLI can change version without changing its path
// or mtime); only probes in flight for the same bin share one exec, and the entry is dropped
// the moment the probe returns.
func Version(ctx context.Context, bin string) string {
	versionMu.Lock()
	if c, ok := versionInflight[bin]; ok {
		versionMu.Unlock()
		versionJoined.Add(1)
		select {
		case <-c.done:
			return c.val
		case <-ctx.Done():
			return ""
		}
	}
	c := &versionCall{done: make(chan struct{})}
	versionInflight[bin] = c
	versionMu.Unlock()

	c.val = probeVersion(ctx, bin)
	versionMu.Lock()
	delete(versionInflight, bin)
	versionMu.Unlock()
	close(c.done)
	return c.val
}

func probeVersion(ctx context.Context, bin string) string {
	ctx, cancel := context.WithTimeout(ctx, versionTimeout)
	defer cancel()
	out, err := versionExec(ctx, bin)
	if err != nil || ctx.Err() != nil {
		return ""
	}
	return sanitizeVersion(out)
}

func sanitizeVersion(out []byte) string {
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.Map(func(r rune) rune {
			if r == utf8.RuneError || unicode.IsControl(r) {
				return -1
			}
			return r
		}, line)
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if len(line) > versionMaxLen {
			cut := versionMaxLen
			for cut > 0 && !utf8.RuneStart(line[cut]) {
				cut--
			}
			line = strings.TrimSpace(line[:cut])
		}
		return line
	}
	return ""
}

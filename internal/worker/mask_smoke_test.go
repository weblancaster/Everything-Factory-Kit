package worker

import (
	"bytes"
	"context"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestMaskSmoke runs the shell command in EFK_MASK_SMOKE_CMD under the production credential mask
// (MaskPrefix, through Run) in EFK_MASK_SMOKE_DIR (default: the current dir), with PATH, HOME,
// LANG and TMPDIR from this process. Output streams to the test log; a non-zero exit fails. It is
// a manual check of real commands (a harness, EFK's own gates) on a real host, so it is skipped
// unless EFK_MASK_SMOKE_CMD is set (docs/linux.md#credential-masking).
func TestMaskSmoke(t *testing.T) {
	command := os.Getenv("EFK_MASK_SMOKE_CMD")
	if command == "" {
		t.Skip("EFK_MASK_SMOKE_CMD is not set: nothing to run under the mask")
	}
	dir := os.Getenv("EFK_MASK_SMOKE_DIR")
	if dir == "" {
		var err error
		if dir, err = os.Getwd(); err != nil {
			t.Fatal(err)
		}
	}
	prefix, err := MaskPrefix(MaskOpts{})
	if err != nil {
		t.Fatal(err)
	}
	var env []string
	for _, k := range []string{"PATH", "HOME", "LANG", "TMPDIR"} {
		if v, ok := os.LookupEnv(k); ok {
			env = append(env, k+"="+v)
		}
	}
	timeout := 50 * time.Minute
	if d, ok := t.Deadline(); ok {
		timeout = time.Until(d) - 30*time.Second
	}
	t.Logf("dir: %s", dir)
	t.Logf("command: %s", command)
	t.Logf("mask: %s", strings.Join(prefix, " "))
	out := &testLog{t: t}
	start := time.Now()
	res, err := Run(context.Background(), Spec{Prefix: prefix, Shell: command, Dir: dir, Env: env, Log: out, Timeout: timeout})
	out.flush()
	t.Logf("result: %+v after %s", res, time.Since(start).Round(time.Second))
	if err != nil || res.Code != 0 || res.TimedOut {
		t.Fatalf("command failed under the mask: %v %+v", err, res)
	}
}

// testLog writes each complete output line to the test log as it arrives.
type testLog struct {
	t   *testing.T
	mu  sync.Mutex
	buf []byte
}

func (l *testLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.buf = append(l.buf, p...)
	for {
		i := bytes.IndexByte(l.buf, '\n')
		if i < 0 {
			return len(p), nil
		}
		l.t.Log(string(l.buf[:i]))
		l.buf = l.buf[i+1:]
	}
}

func (l *testLog) flush() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.buf) > 0 {
		l.t.Log(string(l.buf))
		l.buf = nil
	}
}

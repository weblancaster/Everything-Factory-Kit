//go:build !windows

package serve

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

// RunResponse is the body of a 200 from POST /v1/run.
type RunResponse struct {
	Status int    `json:"status"`
	Stdout string `json:"stdout"`
	Stderr string `json:"stderr"`
}

// MaxStream caps each of stdout and stderr.
const MaxStream = 8 << 20

// capBuffer keeps the first MaxStream bytes (stdout: the JSON head) or, with tail set, the last
// MaxStream bytes (stderr: the efkerr line is the LAST line, parse_cli_error reads it).
type capBuffer struct {
	b    bytes.Buffer
	tail bool
}

func (c *capBuffer) Write(p []byte) (int, error) {
	if c.tail {
		c.b.Write(p)
		if over := c.b.Len() - MaxStream; over > 0 {
			rest := append([]byte(nil), c.b.Bytes()[over:]...)
			c.b.Reset()
			c.b.Write(rest)
		}
		return len(p), nil
	}
	if room := MaxStream - c.b.Len(); room > 0 {
		if len(p) > room {
			c.b.Write(p[:room])
		} else {
			c.b.Write(p)
		}
	}
	return len(p), nil
}

// childEnv is env without the worker markers and EFK_DIR (which moves the default --dir), plus
// EFK_REMOTE_CLIENT naming the paired device that sent the request.
func childEnv(env []string, client string) []string {
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		if strings.HasPrefix(kv, "EFK_WORKER_TOKEN=") || strings.HasPrefix(kv, "EFK_RUN_ID=") || strings.HasPrefix(kv, "EFK_DIR=") || strings.HasPrefix(kv, "EFK_REMOTE_CLIENT=") {
			continue
		}
		out = append(out, kv)
	}
	return append(out, "EFK_REMOTE_CLIENT="+client)
}

// Exec runs a validated request for client. ctx must NOT be the HTTP request's context: a dropped
// connection must not kill efk mid-write. On ctx expiry the child gets SIGTERM, then 10 s grace.
// A non-zero exit is a result, not an error.
func Exec(ctx context.Context, client string, req RunRequest) (RunResponse, error) {
	cmd := exec.CommandContext(ctx, req.Argv[0], req.Argv[1:]...)
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 10 * time.Second
	cmd.Dir = req.Cwd
	cmd.Env = childEnv(os.Environ(), client)
	if req.Stdin != nil {
		cmd.Stdin = strings.NewReader(*req.Stdin)
	}
	so, se := capBuffer{}, capBuffer{tail: true}
	cmd.Stdout, cmd.Stderr = &so, &se
	status := 0
	if err := cmd.Run(); err != nil {
		var ee *exec.ExitError
		if !errors.As(err, &ee) {
			return RunResponse{}, err
		}
		status = ee.ExitCode()
	}
	return RunResponse{Status: status, Stdout: so.b.String(), Stderr: se.b.String()}, nil
}

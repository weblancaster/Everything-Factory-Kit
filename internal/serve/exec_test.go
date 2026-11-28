//go:build !windows

package serve

import (
	"context"
	"runtime"
	"strings"
	"testing"
	"time"
)

func sh(script string) RunRequest {
	return RunRequest{Argv: []string{"sh", "-c", script}}
}

func TestExec(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix only")
	}
	ctx := context.Background()
	got, err := Exec(ctx, "laptop", sh("echo out; echo err >&2; exit 3"))
	if err != nil {
		t.Fatal(err)
	}
	if got != (RunResponse{Status: 3, Stdout: "out\n", Stderr: "err\n"}) {
		t.Fatalf("got %+v", got)
	}

	got, err = Exec(ctx, "laptop", sh("head -c 9000000 /dev/zero"))
	if err != nil || len(got.Stdout) != MaxStream {
		t.Fatalf("stdout len %d err %v", len(got.Stdout), err)
	}

	got, err = Exec(ctx, "laptop", sh("head -c 9000000 /dev/zero >&2; echo LAST >&2"))
	if err != nil || len(got.Stderr) != MaxStream || !strings.HasSuffix(got.Stderr, "LAST\n") {
		t.Fatalf("stderr len %d suffix ok %v err %v", len(got.Stderr), strings.HasSuffix(got.Stderr, "LAST\n"), err)
	}

	in := "hi"
	req := sh("cat")
	req.Stdin = &in
	if got, err = Exec(ctx, "laptop", req); err != nil || got.Stdout != "hi" {
		t.Fatalf("stdin: %+v %v", got, err)
	}

	if _, err := Exec(ctx, "laptop", RunRequest{Argv: []string{"/nonexistent/efk-xyz"}}); err == nil {
		t.Fatal("missing binary: want error")
	}
}

func TestExecEnv(t *testing.T) {
	t.Setenv("EFK_RUN_ID", "r1")
	t.Setenv("EFK_WORKER_TOKEN", "x")
	t.Setenv("EFK_DIR", "/x")
	t.Setenv("EFK_REMOTE_CLIENT", "spoofed")
	got, err := Exec(context.Background(), "laptop", sh("env"))
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"EFK_RUN_ID=", "EFK_WORKER_TOKEN=", "EFK_DIR=", "EFK_REMOTE_CLIENT=spoofed"} {
		if strings.Contains(got.Stdout, bad) {
			t.Errorf("child env has %s", bad)
		}
	}
	if !strings.Contains(got.Stdout, "EFK_REMOTE_CLIENT=laptop\n") {
		t.Error("child env lacks EFK_REMOTE_CLIENT=laptop")
	}
}

func TestExecTimeoutSIGTERM(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	got, err := Exec(ctx, "laptop", sh(`trap "echo TERM; exit 7" TERM; sleep 5 >/dev/null 2>&1 & wait`))
	if err != nil {
		t.Fatal(err)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("took %v", d)
	}
	if got.Status != 7 || !strings.Contains(got.Stdout, "TERM") {
		t.Fatalf("got %+v", got)
	}
}

package worker

import (
	"bytes"
	"context"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func skipWindows(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("posix process groups")
	}
}

func TestRunExitCodeAndStdin(t *testing.T) {
	skipWindows(t)
	var log bytes.Buffer
	res, err := Run(context.Background(), Spec{Shell: "cat; echo done; exit 3", Dir: t.TempDir(), Log: &log, Timeout: 10 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if res.Code != 3 || res.TimedOut || log.String() != "done\n" {
		t.Fatalf("%+v %q", res, log.String())
	}
}

func TestRunArgvAndEnv(t *testing.T) {
	skipWindows(t)
	var log bytes.Buffer
	res, err := Run(context.Background(), Spec{Argv: []string{"sh", "-c", "echo \"$FOO\""}, Env: []string{"FOO=bar", "PATH=/bin:/usr/bin"}, Log: &log, Timeout: 10 * time.Second})
	if err != nil || res.Code != 0 || log.String() != "bar\n" {
		t.Fatalf("%v %+v %q", err, res, log.String())
	}
}

func TestRunRedactsSecrets(t *testing.T) {
	skipWindows(t)
	var log bytes.Buffer
	_, err := Run(context.Background(), Spec{Shell: "echo token ghp_abcdefghijklmnopqrstuvwxyz; echo sk-abcdefghijklmnopqrstuv >&2", Log: &log, Timeout: 10 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(log.String(), "ghp_") || strings.Contains(log.String(), "sk-abc") || strings.Count(log.String(), "[REDACTED]") != 2 {
		t.Fatalf("%q", log.String())
	}
}

func TestRunTimeoutKillsGroup(t *testing.T) {
	skipWindows(t)
	if _, err := exec.LookPath("pgrep"); err != nil {
		t.Skip("no pgrep")
	}
	var pgid int
	start := time.Now()
	res, err := Run(context.Background(), Spec{
		Shell: "trap '' TERM; sleep 30 & sleep 30 & wait", Timeout: 300 * time.Millisecond, Grace: 200 * time.Millisecond,
		OnStart: func(pid int) { pgid = pid },
	})
	if err != nil {
		t.Fatal(err)
	}
	if !res.TimedOut || time.Since(start) > 10*time.Second {
		t.Fatalf("%+v after %s", res, time.Since(start))
	}
	time.Sleep(100 * time.Millisecond)
	out, _ := exec.Command("pgrep", "-g", strconv.Itoa(pgid)).Output()
	if len(bytes.TrimSpace(out)) != 0 {
		t.Fatalf("orphans in group %d: %s", pgid, out)
	}
}

func TestRunLeaderExitKillsStragglers(t *testing.T) {
	skipWindows(t)
	if _, err := exec.LookPath("pgrep"); err != nil {
		t.Skip("no pgrep")
	}
	var pgid int
	res, err := Run(context.Background(), Spec{Shell: "sleep 30 >/dev/null 2>&1 & exit 0", Timeout: 10 * time.Second, OnStart: func(pid int) { pgid = pid }})
	if err != nil || res.Code != 0 {
		t.Fatal(err, res)
	}
	time.Sleep(100 * time.Millisecond)
	out, _ := exec.Command("pgrep", "-g", strconv.Itoa(pgid)).Output()
	if len(bytes.TrimSpace(out)) != 0 {
		t.Fatalf("orphans in group %d: %s", pgid, out)
	}
}

func TestRunCancel(t *testing.T) {
	skipWindows(t)
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(200 * time.Millisecond); cancel() }()
	res, err := Run(ctx, Spec{Shell: "sleep 30", Timeout: time.Minute, Grace: 100 * time.Millisecond})
	if err != nil || !res.Stopped {
		t.Fatal(err, res)
	}
}

func TestRunStallKillsQuietWorker(t *testing.T) {
	skipWindows(t)
	for _, ndjson := range []bool{false, true} {
		start := time.Now()
		res, err := Run(context.Background(), Spec{Shell: "echo hi; sleep 30", NDJSON: ndjson, Timeout: 30 * time.Second,
			StallTimeout: 300 * time.Millisecond, Grace: 200 * time.Millisecond})
		if err != nil {
			t.Fatal(err)
		}
		if !res.Stalled || res.TimedOut || res.Stopped || time.Since(start) > 10*time.Second {
			t.Fatalf("ndjson=%v: %+v after %s", ndjson, res, time.Since(start))
		}
	}
}

// Output on either pipe resets the idle timer: a worker that never stays quiet for a full
// StallTimeout runs well past it.
func TestRunStallTimerResetsOnOutput(t *testing.T) {
	skipWindows(t)
	start := time.Now()
	var log bytes.Buffer
	res, err := Run(context.Background(), Spec{Shell: "for i in 1 2 3 4 5 6; do echo out$i; echo err$i >&2; sleep 0.2; done",
		Log: &log, NDJSON: true, Timeout: 30 * time.Second, StallTimeout: 500 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if res.Stalled || res.TimedOut || res.Code != 0 || time.Since(start) < 1000*time.Millisecond {
		t.Fatalf("%+v after %s", res, time.Since(start))
	}
}

// Bytes without a newline are activity too: a long line still being written is not a stall.
func TestRunStallTimerResetsOnPartialLine(t *testing.T) {
	skipWindows(t)
	res, err := Run(context.Background(), Spec{Shell: "for i in 1 2 3 4 5 6; do printf x; sleep 0.2; done; echo",
		Timeout: 30 * time.Second, StallTimeout: 500 * time.Millisecond})
	if err != nil || res.Stalled || res.Code != 0 {
		t.Fatalf("%v %+v", err, res)
	}
}

func TestRunStallDisabledWhenZero(t *testing.T) {
	skipWindows(t)
	res, err := Run(context.Background(), Spec{Shell: "sleep 1", Timeout: 30 * time.Second})
	if err != nil || res.Stalled || res.TimedOut || res.Code != 0 {
		t.Fatalf("%v %+v", err, res)
	}
}

// The wall clock still wins when it is shorter: TimedOut, not Stalled.
func TestRunWallClockBeforeStall(t *testing.T) {
	skipWindows(t)
	res, err := Run(context.Background(), Spec{Shell: "sleep 30", Timeout: 300 * time.Millisecond,
		StallTimeout: 20 * time.Second, Grace: 200 * time.Millisecond})
	if err != nil || !res.TimedOut || res.Stalled {
		t.Fatalf("%v %+v", err, res)
	}
}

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

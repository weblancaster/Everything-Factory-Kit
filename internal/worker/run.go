package worker

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
)

// Spec is one worker process. Exactly one of Argv (exec'd directly) or Shell (`sh -c`) is set.
type Spec struct {
	Argv    []string
	Shell   string
	Prefix  []string // put in front of the command's argv (MaskPrefix's bwrap … --); nil = none
	Dir     string
	Env     []string // full env; nil = empty env (never the parent's)
	Log     io.Writer
	Timeout time.Duration
	Grace   time.Duration // SIGTERM→SIGKILL; default 5s
	OnStart func(pgid int)
}

type Result struct {
	Code     int
	TimedOut bool
	Stopped  bool
}

// Run starts the worker in its own process group with stdin=/dev/null, streams stdout+stderr
// through Redact into Log, and enforces the wall clock: on timeout or ctx cancel it SIGTERMs the
// group, then SIGKILLs it after Grace. The group is always SIGKILLed once the leader exits so no
// straggler outlives the run. Port of runWorker (src/spawn.ts).
func Run(ctx context.Context, s Spec) (Result, error) {
	argv := s.Argv
	if len(argv) == 0 {
		argv = shellArgv(s.Shell)
	}
	if len(s.Prefix) > 0 {
		argv = append(append([]string(nil), s.Prefix...), argv...)
	}
	if s.Grace <= 0 {
		s.Grace = 5 * time.Second
	}
	if s.Log == nil {
		s.Log = io.Discard
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir, cmd.Env = s.Dir, s.Env
	if cmd.Env == nil {
		cmd.Env = []string{}
	}
	setGroup(cmd)
	null, err := os.Open(os.DevNull)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = null.Close() }()
	cmd.Stdin = null
	outR, outW, err := os.Pipe()
	if err != nil {
		return Result{}, err
	}
	cmd.Stdout, cmd.Stderr = outW, outW
	if err := cmd.Start(); err != nil {
		_ = outR.Close()
		_ = outW.Close()
		return Result{Code: 127}, nil
	}
	_ = outW.Close()
	pgid := cmd.Process.Pid
	if s.OnStart != nil {
		s.OnStart(pgid)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go pump(outR, &lockedWriter{w: s.Log}, wg.Done)

	waited := make(chan error, 1)
	go func() { waited <- cmd.Wait() }()
	var res Result
	timer := time.NewTimer(s.Timeout)
	defer timer.Stop()
	var hard <-chan time.Time
	terminate := func() {
		if hard == nil {
			killGroup(pgid, false)
			hard = time.After(s.Grace)
		}
	}
	var werr error
loop:
	for {
		select {
		case werr = <-waited:
			break loop
		case <-timer.C:
			res.TimedOut = true
			terminate()
		case <-ctx.Done():
			if !res.TimedOut {
				res.Stopped = true
			}
			terminate()
			ctx = context.Background()
		case <-hard:
			killGroup(pgid, true)
		}
	}
	killGroup(pgid, true) // stragglers that outlived the leader
	// Drain output before closing: the group is dead, so the pipe hits EOF. Bound
	// the wait in case a process escaped the group and still holds the pipe.
	drained := make(chan struct{})
	go func() { wg.Wait(); close(drained) }()
	select {
	case <-drained:
	case <-time.After(2 * time.Second):
		_ = outR.Close()
		<-drained
	}
	_ = outR.Close()
	var ee *exec.ExitError
	switch {
	case werr == nil:
	case errors.As(werr, &ee):
		res.Code = ee.ExitCode()
		if res.Code < 0 {
			res.Code = 128 + 9
		}
	default:
		return res, werr
	}
	return res, nil
}

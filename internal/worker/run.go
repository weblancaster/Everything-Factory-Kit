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
	// NDJSON marks a harness whose stdout is NDJSON events. Stdout and stderr then use separate
	// pipes (interleaved writes of a long JSON line could corrupt it): stderr goes through the text
	// pump into Log, stdout through the NDJSON processor, which writes redacted completed events
	// as valid JSON lines to Stream and readable text to Log.
	NDJSON bool
	Stream io.Writer // nil = discard; only used with NDJSON
	// StallTimeout kills the worker when neither stdout nor stderr delivers a byte for this long
	// (0 = off). Every read resets the idle timer; the wall-clock Timeout still applies.
	StallTimeout time.Duration
}

type Result struct {
	Code     int
	TimedOut bool
	Stopped  bool
	Stalled  bool // killed by StallTimeout (TimedOut is false)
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
	var errR, errW *os.File
	if s.NDJSON {
		if errR, errW, err = os.Pipe(); err != nil {
			_ = outR.Close()
			_ = outW.Close()
			return Result{}, err
		}
		cmd.Stderr = errW
	}
	if err := cmd.Start(); err != nil {
		_ = outR.Close()
		_ = outW.Close()
		if s.NDJSON {
			_ = errR.Close()
			_ = errW.Close()
		}
		return Result{Code: 127}, nil
	}
	_ = outW.Close()
	if s.NDJSON {
		_ = errW.Close()
	}
	pgid := cmd.Process.Pid
	if s.OnStart != nil {
		s.OnStart(pgid)
	}
	// Every byte read from either pipe is activity: it resets the stall timer (never blocks).
	activity := make(chan struct{}, 1)
	var outRd, errRd io.Reader = outR, nil
	if s.StallTimeout > 0 {
		touch := func() {
			select {
			case activity <- struct{}{}:
			default:
			}
		}
		outRd = &activityReader{r: outR, touch: touch}
		if s.NDJSON {
			errRd = &activityReader{r: errR, touch: touch}
		}
	} else if s.NDJSON {
		errRd = errR
	}
	var wg sync.WaitGroup
	lw := &lockedWriter{w: s.Log}
	wg.Add(1)
	if s.NDJSON {
		stream := s.Stream
		if stream == nil {
			stream = io.Discard
		}
		go ndjsonPump(outRd, lw, stream, wg.Done)
		wg.Add(1)
		go pump(errRd, lw, wg.Done)
	} else {
		go pump(outRd, lw, wg.Done)
	}

	waited := make(chan error, 1)
	go func() { waited <- cmd.Wait() }()
	var res Result
	timer := time.NewTimer(s.Timeout)
	defer timer.Stop()
	var hard <-chan time.Time
	var stallC <-chan time.Time
	var stall *time.Timer
	if s.StallTimeout > 0 {
		stall = time.NewTimer(s.StallTimeout)
		defer stall.Stop()
		stallC = stall.C
	}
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
		case <-activity:
			if stallC != nil {
				if !stall.Stop() {
					select {
					case <-stall.C:
					default:
					}
				}
				stall.Reset(s.StallTimeout)
			}
		case <-stallC:
			stallC = nil
			if !res.TimedOut && !res.Stopped {
				res.Stalled = true
			}
			terminate()
		case <-timer.C:
			if !res.Stalled {
				res.TimedOut = true
			}
			terminate()
		case <-ctx.Done():
			if !res.TimedOut && !res.Stalled {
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
		if errR != nil {
			_ = errR.Close()
		}
		<-drained
	}
	_ = outR.Close()
	if errR != nil {
		_ = errR.Close()
	}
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

// activityReader calls touch whenever a read returns bytes.
type activityReader struct {
	r     io.Reader
	touch func()
}

func (a *activityReader) Read(p []byte) (int, error) {
	n, err := a.r.Read(p)
	if n > 0 {
		a.touch()
	}
	return n, err
}

package cli

import (
	"context"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// waitStates are the task statuses `efk wait --until` accepts: every board task status.
var waitStates = []string{board.StatusQueued, board.StatusClaimed, board.StatusSubmitted, board.StatusVerifiedPass,
	board.StatusVerifiedFail, board.StatusReleased, board.StatusBlocked, board.StatusBlockedHuman, board.StatusCancelled}

// waitClosed never change (TASK_CLOSED): a wait whose --until names neither ends WAIT_UNREACHABLE.
var waitClosed = []string{board.StatusReleased, board.StatusCancelled}

// waitParked leave only by a human's `efk unblock` (or `efk requeue` for blocked); the daemon
// never moves them. A wait whose --until names neither ends WAIT_NEEDS_HUMAN.
var waitParked = []string{board.StatusBlocked, board.StatusBlockedHuman}

const (
	waitDefaultTimeout  = 30 * time.Minute
	waitMaxTimeout      = 24 * time.Hour
	waitDefaultInterval = 2 * time.Second
	waitMinInterval     = 100 * time.Millisecond
	waitMaxInterval     = 5 * time.Minute
	waitMaxReadErrors   = 3 // consecutive failed board reads before efk wait gives up
)

// waiter holds the seams of `efk wait`: Wait uses the real clock and FSStore.Board, tests fakes.
type waiter struct {
	reg   *effect.Registry
	now   func() time.Time
	sleep func(time.Duration)
	read  func(context.Context, *store.FSStore) (board.Board, error) // nil: FSStore.Board
}

// Wait implements `efk wait <task> --until S[,S...] [--timeout D] [--interval D] [--dir D]`
// (read-only): it re-reads the board every interval until the task's status is one of S, then
// prints {id, status, attempt, last_error, pending, until, reached}. It prints the same JSON,
// with reached false, before it fails WAIT_UNREACHABLE (released or cancelled, not in S),
// WAIT_NEEDS_HUMAN (blocked or blocked_human not in S, or an `efk pending` item of the task) or
// WAIT_TIMEOUT.
func Wait(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		return (&waiter{reg: reg, now: time.Now, sleep: time.Sleep}).run(args, out, errw)
	}
}

func (w *waiter) run(args []string, out, errw io.Writer) error {
	synopsis := "efk wait <task_id> --until S[,S...] [--timeout 30m] [--interval 2s] [--dir D]"
	fs := flag.NewFlagSet("wait", flag.ContinueOnError)
	fs.SetOutput(io.Discard) // stderr carries only the JSON error (as in costcmd.go)
	dir := dirFlag(fs)
	untilFlag := fs.String("until", "", "task statuses to wait for, comma-separated")
	timeout := fs.Duration("timeout", waitDefaultTimeout, "give up after this long (at most 24h)")
	interval := fs.Duration("interval", waitDefaultInterval, "time between board reads (100ms to 5m)")
	// Flags may come before or after the task id (`efk wait --dir D <task> --until S`).
	var pos []string
	for rest := args; ; {
		if err := fs.Parse(rest); err != nil {
			return efkerr.New("USAGE", synopsis+": "+err.Error())
		}
		if fs.NArg() == 0 {
			break
		}
		pos, rest = append(pos, fs.Arg(0)), fs.Args()[1:]
	}
	untilSet := false // an explicit empty --until is a value (refused below), not a missing flag
	fs.Visit(func(f *flag.Flag) { untilSet = untilSet || f.Name == "until" })
	if len(pos) != 1 || pos[0] == "" || !untilSet {
		return efkerr.New("USAGE", synopsis)
	}
	id := pos[0]
	var until []string
	for _, s := range strings.Split(*untilFlag, ",") {
		s = strings.TrimSpace(s)
		if !slices.Contains(waitStates, s) {
			return efkerr.New("USAGE", fmt.Sprintf("--until %q is not a task status; use one or more of %s", s, strings.Join(waitStates, ",")))
		}
		if !slices.Contains(until, s) {
			until = append(until, s)
		}
	}
	if *timeout <= 0 || *timeout > waitMaxTimeout {
		return efkerr.New("USAGE", "--timeout must be above 0 and at most 24h")
	}
	if *interval < waitMinInterval || *interval > waitMaxInterval {
		return efkerr.New("USAGE", "--interval must be between 100ms and 5m")
	}
	ctx := context.Background()
	// Never Close this store: FSStore.Close takes board.lock and saves a snapshot. Board takes
	// no lock and, after the first read, folds only the events appended since.
	s := store.Open(filepath.Clean(*dir), store.Options{})
	blobs := eventlog.Blobs{Dir: filepath.Join(filepath.Clean(*dir), "blobs", "sha256")}
	read := w.read
	if read == nil {
		read = func(ctx context.Context, s *store.FSStore) (board.Board, error) { return s.Board(ctx) }
	}
	deadline := w.now().Add(*timeout)
	for failed := 0; ; {
		b, err := read(ctx, s)
		var item string
		// Only a status that none of the rules below decides can wait on a human item.
		if t := b.Tasks[id]; err == nil && t != nil && !slices.Contains(until, t.Status) &&
			!slices.Contains(waitClosed, t.Status) && !slices.Contains(waitParked, t.Status) {
			item, err = humanItem(b, w.reg, blobs, id)
		}
		left := deadline.Sub(w.now()) // after the reads: a read that crosses the deadline gets no sleep
		if err != nil {
			// A failed read is retried on the next interval; the third in a row ends the wait.
			if failed++; failed >= waitMaxReadErrors || left <= 0 {
				return err
			}
			w.sleep(min(*interval, left))
			continue
		}
		failed = 0
		t := b.Tasks[id]
		if t == nil {
			return taskNotFound(id)
		}
		reached := slices.Contains(until, t.Status)
		closed, parked := slices.Contains(waitClosed, t.Status), slices.Contains(waitParked, t.Status)
		if !reached && !closed && !parked && item == "" && left > 0 {
			w.sleep(min(*interval, left))
			continue
		}
		res := map[string]any{"id": id, "status": t.Status, "attempt": t.Attempt, "last_error": t.LastError, "pending": item, "until": until, "reached": reached}
		if err := writeJSON(out, res); err != nil {
			return err
		}
		want, at := strings.Join(until, ","), t.Status
		if t.LastError != "" {
			at += " (" + t.LastError + ")"
		}
		switch {
		case reached:
			return nil
		case closed:
			return efkerr.New("WAIT_UNREACHABLE", fmt.Sprintf("task %s stopped at %s, not %s", id, at, want))
		case parked:
			return efkerr.New("WAIT_NEEDS_HUMAN", fmt.Sprintf("task %s stopped at %s, not %s", id, at, want))
		case item != "":
			return efkerr.New("WAIT_NEEDS_HUMAN", fmt.Sprintf("task %s is %s and waits for a human on %s (efk pending), not %s", id, t.Status, item, want))
		}
		return efkerr.New("WAIT_TIMEOUT", fmt.Sprintf("task %s is still %s after %s, not %s", id, t.Status, *timeout, want))
	}
}

// humanItem is the id of the first `efk pending` item that belongs to task id (a held folder
// output, or an effect of the task that needs a human yes), or "". It calls pendingItems, the
// function `efk pending` lists (pending.go:67), with the applied config read from its blob by
// config.AppliedAt: both only read, and neither opens or closes a store.
func humanItem(b board.Board, reg *effect.Registry, blobs eventlog.Blobs, id string) (string, error) {
	applied, err := config.AppliedAt(b.ConfigSHA256, blobs)
	if err != nil {
		return "", err
	}
	for _, it := range pendingItems(b, nil, applied, reg, blobs) {
		if it.TaskID == id {
			return it.ID, nil
		}
	}
	return "", nil
}

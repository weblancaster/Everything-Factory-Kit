package cli

import (
	"context"
	"flag"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// Sweep implements `efk sweep`: clean up worker process groups left behind when `efk next` itself
// was SIGKILLed (the only way a runs/<id>/pgid file survives; next removes it on every normal exit).
//   - run no longer claimed by any task → SIGKILL its group if alive (it holds a worker token that
//     no longer means anything), remove the pgid file;
//   - run still claimed but its group is dead → claim_expired{WORKER_GONE} (task requeued);
//   - run claimed and alive → left alone.
func Sweep(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("sweep", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return efkerr.New("USAGE", "efk sweep [--dir D]")
	}
	if os.Getenv("EFK_WORKER_TOKEN") != "" {
		return efkerr.New("WORKER_FORBIDDEN", "efk sweep is not available to workers")
	}
	d := filepath.Clean(*dir)
	files, _ := filepath.Glob(filepath.Join(d, "runs", "*", "pgid"))
	sort.Strings(files)
	ctx := context.Background()
	s := store.Open(d, store.Options{})
	defer func() { _ = s.Close(ctx) }()
	killed, expired := []string{}, []string{}
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		claimedBy := map[string]*board.Task{}
		for _, t := range tx.Board.Tasks {
			if t.Status == board.StatusClaimed && t.RunID != "" {
				claimedBy[t.RunID] = t
			}
		}
		for _, f := range files {
			runID := filepath.Base(filepath.Dir(f))
			b, err := os.ReadFile(f)
			if err != nil {
				continue
			}
			pg, start, ok := worker.ParsePgidRecord(b)
			if !ok {
				_ = os.Remove(f)
				continue
			}
			t, claimed := claimedBy[runID]
			// A group whose leader is not the recorded process (pid reused, or no start time
			// recorded) is not ours: treat it as gone and never signal it.
			alive := worker.GroupAlive(pg) && worker.SameLeader(pg, start)
			switch {
			case claimed && alive:
				continue
			case claimed:
				if _, err := tx.Emit("claim_expired", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: t.TaskID, RunID: runID}, ErrorCode: "WORKER_GONE"}); err != nil {
					return err
				}
				expired = append(expired, t.TaskID)
			case alive:
				worker.KillGroup(pg)
				killed = append(killed, runID)
			}
			_ = os.Remove(f)
		}
		return nil
	})
	if err != nil {
		return err
	}
	killed = append(killed, sweepGates(filepath.Join(d, "locks"))...)
	return writeJSON(out, map[string][]string{"killed": killed, "expired": expired})
}

// sweepGates kills gate groups left by a SIGKILLed verify: the slot lock is free (its holder is
// gone) but locks/gate-<i>.pgid still names a live group with the recorded leader.
func sweepGates(dir string) []string {
	var killed []string
	files, _ := filepath.Glob(filepath.Join(dir, "gate-*.pgid"))
	sort.Strings(files)
	for _, f := range files {
		i, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(filepath.Base(f), "gate-"), ".pgid"))
		if err != nil || !gate.SlotFree(dir, i) {
			continue
		}
		b, _ := os.ReadFile(f)
		if pg, start, ok := worker.ParsePgidRecord(b); ok && worker.GroupAlive(pg) && worker.SameLeader(pg, start) {
			worker.KillGroup(pg)
			killed = append(killed, "gate-"+strconv.Itoa(i))
		}
		_ = os.Remove(f)
	}
	return killed
}

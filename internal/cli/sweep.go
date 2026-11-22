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
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "efk sweep is not available to workers")
	}
	ctx := context.Background()
	killed, expired, err := sweepRuns(ctx, filepath.Clean(*dir), sweepOpts{Gates: true})
	if err != nil {
		return err
	}
	return writeJSON(out, map[string][]string{"killed": killed, "expired": expired})
}

// sweepOpts tunes sweepRuns. SkipTask (optional) names tasks whose claims are never touched (the
// daemon's own in-flight runs); Gates also reaps orphaned gate groups (startup and manual only).
type sweepOpts struct {
	SkipTask func(taskID string) bool
	Gates    bool
}

// sweepRunsFn is the daemon's entry to sweepRuns (test seam).
var sweepRunsFn = sweepRuns

// sweepAfterDecide runs inside the Mutate after every decision is made, before commit (test seam:
// a returned error aborts the Mutate, so nothing may have been removed or killed).
var sweepAfterDecide func() error

type sweepKill struct {
	runID string
	pg    int
	start string
}

// sweepRuns decides inside one Mutate (emit only), then, after a successful commit, removes the
// pgid files and kills the groups (re-checking the leader first). expired holds task ids, killed
// run ids (and gate-<i> ids when opts.Gates). Cancellation stops the sweep early without error.
// A failed Mutate removes and kills nothing and returns empty lists.
func sweepRuns(ctx context.Context, dir string, opts sweepOpts) (killed, expired []string, err error) {
	killed, expired = []string{}, []string{}
	files, err := filepath.Glob(filepath.Join(dir, "runs", "*", "pgid"))
	if err != nil {
		return []string{}, []string{}, err
	}
	sort.Strings(files)
	if ctx.Err() != nil {
		return killed, expired, nil
	}
	s := store.Open(dir, store.Options{})
	defer func() { _ = s.Close(ctx) }()
	var remove []string
	var kills []sweepKill
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		expired, remove, kills = []string{}, nil, nil // the closure may be re-run: start clean
		claimedBy := map[string]*board.Task{}
		for _, t := range tx.Board.Tasks {
			if t.Status == board.StatusClaimed && t.RunID != "" {
				claimedBy[t.RunID] = t
			}
		}
		for _, f := range files {
			if ctx.Err() != nil {
				break
			}
			runID := filepath.Base(filepath.Dir(f))
			b, err := os.ReadFile(f)
			if err != nil {
				continue
			}
			pg, start, ok := worker.ParsePgidRecord(b)
			if !ok {
				remove = append(remove, f)
				continue
			}
			t, claimed := claimedBy[runID]
			if claimed && opts.SkipTask != nil && opts.SkipTask(t.TaskID) {
				continue
			}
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
				kills = append(kills, sweepKill{runID, pg, start})
			}
			remove = append(remove, f)
		}
		if sweepAfterDecide != nil {
			return sweepAfterDecide()
		}
		return nil
	})
	if err != nil {
		return []string{}, []string{}, err
	}
	for _, k := range kills {
		if worker.GroupAlive(k.pg) && worker.SameLeader(k.pg, k.start) {
			worker.KillGroup(k.pg)
			killed = append(killed, k.runID)
		}
	}
	for _, f := range remove {
		_ = os.Remove(f)
	}
	if opts.Gates && ctx.Err() == nil {
		killed = append(killed, sweepGates(filepath.Join(dir, "locks"))...)
	}
	return killed, expired, nil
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

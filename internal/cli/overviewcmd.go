package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/overview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/procstat"
)

// Overview implements `efk overview --json`: a read-only pipeline summary for the desktop app.
// It reads the board once (never Close: no snapshot write), makes one pass over the event log
// and ignores events past the board's head, so a daemon append mid-command never mixes states.
func Overview(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("overview", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		asJSON := fs.Bool("json", false, "print the summary as JSON (required)")
		nowFlag := fs.String("now", "", "RFC3339 time to treat as now (test-only)")
		usage := efkerr.New("USAGE", "efk overview --json [--dir D] [--now RFC3339 (test-only)]")
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 || !*asJSON {
			return usage
		}
		now := time.Now()
		if *nowFlag != "" {
			t, err := time.Parse(time.RFC3339, *nowFlag)
			if err != nil {
				return usage
			}
			now = t
		}
		if _, err := os.Stat(e.file()); err != nil {
			return efkerr.New("NOT_A_FACTORY", "no factory in "+e.dir+" (no efk.yaml)")
		}
		ctx := context.Background()
		b, err := e.store().Board(ctx)
		if err != nil {
			return err
		}
		var events []eventlog.Event
		merges := map[string][]mergeRef{}
		err = eventlog.ReadFrom(ctx, filepath.Join(filepath.Clean(e.dir), "events.jsonl"), 0, "", 0, func(ev eventlog.Event, _ int64) error {
			if ev.Seq > b.HeadSeq {
				return errPastHead
			}
			events = append(events, ev)
			if ev.Type == "effect_proposed" {
				var d eventlog.EffectData
				if json.Unmarshal(ev.Data, &d) == nil && d.Kind == MergeKind && d.TaskID != "" {
					merges[d.TaskID] = append(merges[d.TaskID], mergeRef{ev.Seq, d.ParamsSHA256})
				}
			}
			return nil
		})
		if err != nil && !errors.Is(err, errPastHead) {
			switch {
			case errors.Is(err, eventlog.ErrChain):
				return efkerr.New("EVENT_LOG_TAMPERED", err.Error())
			case errors.Is(err, eventlog.ErrCorrupt):
				return efkerr.New("EVENT_LOG_CORRUPT", err.Error())
			}
			return err
		}
		blobs := e.blobs()
		var file, applied *config.Config
		if f, ferr := config.Load(e.file(), e.opts()); ferr == nil {
			file = f
		}
		if applied, err = config.AppliedAt(b.ConfigSHA256, blobs); err != nil {
			return err
		}
		var pend []overview.Pending
		for _, it := range withLogLines(pendingItems(b, file, applied, reg, blobs), e.dir) { // selfApprovedItems need no human: left out
			pend = append(pend, overview.Pending{ID: it.ID, What: it.What, Blockers: it.Blockers, ErrorCode: it.ErrorCode, TaskID: it.TaskID, LogLine: it.LogLine})
		}
		var dm overview.Daemon
		if sp, serr := serviceFor(e.dir, repoRoot(e.dir)); serr == nil {
			_, statErr := os.Stat(sp.File)
			dm = overview.Daemon{Installed: statErr == nil, Label: sp.Label}
		}
		if held, perr := lock.Probe(filepath.Join(filepath.Clean(e.dir), "locks", "daemon.lock")); perr == nil {
			dm.Running = &held
		}
		if procstat.Supported { // one small file read: overview never walks the disk or sleeps
			var rf *procstat.File
			if f, ok := procstat.Read(procstat.Path(e.dir)); ok {
				rf = &f
			}
			folder := applied.Folder() || (applied == nil && file.Folder())
			dm.Resources = overview.ResourcesFrom(rf, now, folder)
		}
		ov := overview.Build(overview.Input{
			Board: b, Events: events, Now: now, Pending: pend, Daemon: dm,
			Title: func(id string) string { return overviewTitle(b, blobs, id) },
			PlanTitle: func(id string) string {
				if p, perr := LoadPlan(b, blobs, id); perr == nil {
					return p.Title
				}
				return ""
			},
			PR: func(id string) *int { return mergePR(blobs, merges[id]) },
		})
		return writeJSON(out, ov)
	}
}

// errPastHead stops the log scan at the first event newer than the board read.
var errPastHead = errors.New("past board head")

type mergeRef struct {
	seq    uint64
	params string
}

// mergePR is the PR number of the task's latest merge effect whose params blob decodes.
func mergePR(blobs eventlog.Blobs, refs []mergeRef) *int {
	sort.Slice(refs, func(i, j int) bool { return refs[i].seq > refs[j].seq })
	for _, r := range refs {
		raw, err := blobs.Get(r.params)
		if err != nil {
			continue
		}
		var p struct {
			Repo string `json:"repo"`
			PR   int    `json:"pr"`
		}
		if json.Unmarshal(raw, &p) == nil && p.PR > 0 {
			n := p.PR
			return &n
		}
	}
	return nil
}

// overviewTitle is the raw task text (taskDescription); "" when the plan blob is missing.
func overviewTitle(b board.Board, blobs eventlog.Blobs, id string) string {
	t := b.Tasks[id]
	if t == nil {
		return ""
	}
	return taskDescription(b, blobs, t)
}

package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// plannerHistoryLimit caps the tasks listed in a PLAN capsule's Recent factory history.
const plannerHistoryLimit = 25

// taskHistoryMeta is what one event-log scan knows about a task: the highest seq of any event
// bound to it, the failing gates of its latest verified_fail (cleared by a later verified_pass),
// and its merge effects (for the PR number).
type taskHistoryMeta struct {
	LastSeq     uint64
	FailedGates []string
	MergeRefs   []mergeRef
}

// scanTaskEvents folds one event into meta. It is the one log scan shared by `efk overview` and
// plannerHistory; events must arrive in seq order.
func scanTaskEvents(meta map[string]*taskHistoryMeta, ev eventlog.Event) {
	var d eventlog.RunData
	if json.Unmarshal(ev.Data, &d) != nil || d.TaskID == "" {
		return
	}
	m := meta[d.TaskID]
	if m == nil {
		m = &taskHistoryMeta{}
		meta[d.TaskID] = m
	}
	if ev.Seq > m.LastSeq {
		m.LastSeq = ev.Seq
	}
	switch ev.Type {
	case "effect_proposed":
		var e eventlog.EffectData
		if json.Unmarshal(ev.Data, &e) == nil && e.Kind == MergeKind {
			m.MergeRefs = append(m.MergeRefs, mergeRef{ev.Seq, e.ParamsSHA256})
		}
	case "verified_fail":
		m.FailedGates = nil
		for name, code := range d.GateCodes {
			if code != 0 {
				m.FailedGates = append(m.FailedGates, name)
			}
		}
		sort.Strings(m.FailedGates)
	case "verified_pass":
		m.FailedGates = nil
	}
}

// plannerHistory projects up to limit finished tasks (released, blocked_human, cancelled), most
// recent activity first, as one kernel-typed line each. It never reads worker summaries, titles,
// logs or PR bodies: only board fields, gate exit codes and the merge PR number.
func plannerHistory(b board.Board, blobs eventlog.Blobs, meta map[string]*taskHistoryMeta, limit int) string {
	var ids []string
	for id, t := range b.Tasks {
		switch t.Status {
		case board.StatusReleased, board.StatusBlockedHuman, board.StatusCancelled:
			ids = append(ids, id)
		}
	}
	seq := func(id string) uint64 {
		if m := meta[id]; m != nil {
			return m.LastSeq
		}
		return 0
	}
	sort.Slice(ids, func(i, j int) bool {
		if si, sj := seq(ids[i]), seq(ids[j]); si != sj {
			return si > sj
		}
		return ids[i] < ids[j]
	})
	if limit > 0 && len(ids) > limit {
		ids = ids[:limit]
	}
	lines := make([]string, 0, len(ids))
	for _, id := range ids {
		t := b.Tasks[id]
		errCode, pr, gates := "none", "none", "none"
		if t.LastError != "" {
			errCode = t.LastError
		}
		if m := meta[id]; m != nil {
			if n := mergePR(blobs, m.MergeRefs); n != nil {
				pr = fmt.Sprintf("#%d", *n)
			}
			if len(m.FailedGates) > 0 {
				gates = strings.Join(m.FailedGates, ",")
			}
		}
		lines = append(lines, fmt.Sprintf("%s | status=%s | attempts=%d | error=%s | pr=%s | failed_gates=%s", id, t.Status, t.Attempt, errCode, pr, gates))
	}
	return strings.Join(lines, "\n")
}

// plannerHistoryFor reads the board and scans the event log once, read-only. "" on any error:
// history is context, never a reason to fail a claim.
func (e *cfgEnv) plannerHistoryFor(ctx context.Context) string {
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return ""
	}
	meta := map[string]*taskHistoryMeta{}
	err = s.Tail(ctx, 0, func(ev eventlog.Event) error {
		if ev.Seq > b.HeadSeq {
			return errPastHead
		}
		scanTaskEvents(meta, ev)
		return nil
	})
	if err != nil && err != errPastHead {
		return ""
	}
	return plannerHistory(b, e.blobs(), meta, plannerHistoryLimit)
}

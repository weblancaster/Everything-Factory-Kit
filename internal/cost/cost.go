// Package cost folds the event log into per-run usage units and sums them. It is pure: callers
// read the board and events. A unit is one (task_id, run_id) pair; its window event is the
// FIRST terminal-or-run_usage event, and no other timestamp is used. Costs are never repriced:
// each run_usage event's stored cost_usd is summed as recorded.
package cost

import (
	"encoding/json"
	"math"
	"sort"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// terminal are the event types that close a run (when they carry its run_id).
var terminal = map[string]bool{
	"verified_pass": true, "verified_fail": true, "result_invalid": true, "claim_expired": true,
	"blocked_human": true, "blocked": true, "task_cancelled": true,
}

// Run is one (task, run) unit that reached a terminal event or has a run_usage event.
type Run struct {
	TaskID, RunID    string
	PlanID, Role     string
	Model            string // "unknown" without run_usage
	At               time.Time
	Usage            *eventlog.UsageData
	terminal, opened bool
}

// Collect folds events (seq <= head) into runs, ordered by window event.
func Collect(b board.Board, events []eventlog.Event, head uint64) []Run {
	type key struct{ task, run string }
	byKey := map[key]*Run{}
	var order []*Run
	openRun := map[string]string{} // task -> latest claimed run id with no terminal event yet
	get := func(task, run string, ts time.Time) *Run {
		k := key{task, run}
		r := byKey[k]
		if r == nil {
			r = &Run{TaskID: task, RunID: run}
			byKey[k] = r
		}
		return r
	}
	// seen marks the first terminal-or-usage event (the window event).
	seen := func(r *Run, ts time.Time) {
		if !r.opened {
			r.opened, r.At = true, ts
			order = append(order, r)
		}
	}
	for _, e := range events {
		if e.Seq > head {
			break
		}
		switch {
		case e.Type == "claimed":
			var d eventlog.RunData
			if json.Unmarshal(e.Data, &d) == nil && d.TaskID != "" && d.RunID != "" {
				if r := byKey[key{d.TaskID, d.RunID}]; r == nil || !r.terminal {
					openRun[d.TaskID] = d.RunID
				}
			}
		case e.Type == "run_usage":
			var d eventlog.UsageData
			if json.Unmarshal(e.Data, &d) != nil || d.TaskID == "" || d.RunID == "" {
				continue
			}
			r := get(d.TaskID, d.RunID, e.TS)
			if r.Usage != nil {
				continue
			}
			u := d
			r.Usage = &u
			seen(r, e.TS)
		case terminal[e.Type]:
			var d eventlog.RunData
			if json.Unmarshal(e.Data, &d) != nil || d.TaskID == "" {
				continue
			}
			runID := d.RunID
			if runID == "" {
				if e.Type != "claim_expired" || openRun[d.TaskID] == "" {
					continue
				}
				runID = openRun[d.TaskID]
			}
			r := get(d.TaskID, runID, e.TS)
			r.terminal = true
			if openRun[d.TaskID] == runID {
				delete(openRun, d.TaskID)
			}
			seen(r, e.TS)
		}
	}
	for _, r := range order {
		if t := b.Tasks[r.TaskID]; t != nil {
			r.PlanID, r.Role = t.PlanID, t.Role
		}
		r.Model = "unknown"
		if u := r.Usage; u != nil {
			if u.Role != "" {
				r.Role = u.Role
			}
			if u.Model != "" {
				r.Model = u.Model
			}
		}
	}
	out := make([]Run, len(order))
	for i, r := range order {
		out[i] = *r
	}
	return out
}

// Totals are the sums over a set of runs. Counter meanings (all per unit):
// TotalRuns = terminal or run_usage; Runs = has run_usage; UnpricedRuns = run_usage with
// cost_usd null; UsageRuns = run_usage whose source is harness|result.
type Totals struct {
	CostUSD          float64 `json:"cost_usd"`
	InputTokens      int64   `json:"input_tokens"`
	OutputTokens     int64   `json:"output_tokens"`
	CacheReadTokens  int64   `json:"cache_read_tokens"`
	CacheWriteTokens int64   `json:"cache_write_tokens"`
	Runs             int     `json:"runs"`
	UnpricedRuns     int     `json:"unpriced_runs"`
	UsageRuns        int     `json:"usage_runs"`
	TotalRuns        int     `json:"total_runs"`
}

// PricedRuns is Runs - UnpricedRuns.
func (t Totals) PricedRuns() int { return t.Runs - t.UnpricedRuns }

func (t *Totals) add(r Run) {
	t.TotalRuns++
	u := r.Usage
	if u == nil {
		return
	}
	t.Runs++
	t.InputTokens += u.InputTokens
	t.OutputTokens += u.OutputTokens
	t.CacheReadTokens += u.CacheReadTokens
	t.CacheWriteTokens += u.CacheWriteTokens
	if u.UsageSource == "harness" || u.UsageSource == "result" {
		t.UsageRuns++
	}
	if u.CostUSD == nil {
		t.UnpricedRuns++
		return
	}
	t.CostUSD += *u.CostUSD
}

func (t *Totals) round() { t.CostUSD = math.Round(t.CostUSD*1e12) / 1e12 }

// Row is one group's totals.
type Row struct {
	Key string `json:"key"`
	Totals
}

// Report is the result of Summarize.
type Report struct {
	PriceTables []string
	Total       Totals
	Rows        []Row
}

// InWindow reports whether the run's window event is in [from, to); nil bounds are open.
func InWindow(r Run, from, to *time.Time) bool {
	return (from == nil || !r.At.Before(*from)) && (to == nil || r.At.Before(*to))
}

// KeyFn returns the grouping key of a run.
type KeyFn func(Run) string

// Key returns the key function for --by task|plan|role|model (nil for anything else).
func Key(by string) KeyFn {
	switch by {
	case "task":
		return func(r Run) string { return r.TaskID }
	case "plan":
		return func(r Run) string {
			if r.PlanID == "" {
				return "none"
			}
			return r.PlanID
		}
	case "role":
		return func(r Run) string {
			if r.Role == "" {
				return "none"
			}
			return r.Role
		}
	case "model":
		return func(r Run) string { return r.Model }
	}
	return nil
}

// PriceTables lists the distinct price tables of the priced runs, sorted.
func PriceTables(runs []Run) []string {
	set := map[string]bool{}
	for _, r := range runs {
		if u := r.Usage; u != nil && u.CostUSD != nil && u.PriceTable != "" {
			set[u.PriceTable] = true
		}
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// Sum totals runs (already windowed/filtered).
func Sum(runs []Run) Totals {
	var t Totals
	for _, r := range runs {
		t.add(r)
	}
	t.round()
	return t
}

// Summarize groups runs by key, sorted by cost desc then key.
func Summarize(runs []Run, key KeyFn) Report {
	rep := Report{PriceTables: PriceTables(runs), Total: Sum(runs), Rows: []Row{}}
	m := map[string]*Row{}
	for _, r := range runs {
		k := key(r)
		row := m[k]
		if row == nil {
			row = &Row{Key: k}
			m[k] = row
		}
		row.add(r)
	}
	for _, row := range m {
		row.round()
		rep.Rows = append(rep.Rows, *row)
	}
	sort.Slice(rep.Rows, func(i, j int) bool {
		a, b := rep.Rows[i], rep.Rows[j]
		if a.CostUSD != b.CostUSD {
			return a.CostUSD > b.CostUSD
		}
		return a.Key < b.Key
	})
	return rep
}

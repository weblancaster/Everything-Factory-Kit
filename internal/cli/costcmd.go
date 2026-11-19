package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/cost"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// parseSince resolves --since against now: YYYY-MM-DD (local midnight) or <n>d / <n>h back from now.
func parseSince(s string, now time.Time) (time.Time, bool) {
	if t, err := time.ParseInLocation("2006-01-02", s, now.Location()); err == nil {
		return t, true
	}
	if len(s) < 2 {
		return time.Time{}, false
	}
	n, err := strconv.Atoi(s[:len(s)-1])
	if err != nil || n < 0 || s[0] == '+' {
		return time.Time{}, false
	}
	switch s[len(s)-1] {
	case 'd':
		return now.Add(-time.Duration(n) * 24 * time.Hour), true
	case 'h':
		return now.Add(-time.Duration(n) * time.Hour), true
	}
	return time.Time{}, false
}

func costTS(t time.Time) string { return t.Format(time.RFC3339) }

type costJSON struct {
	From        *string     `json:"from"`
	To          string      `json:"to"`
	By          string      `json:"by"`
	PriceTables []string    `json:"price_tables"`
	Total       cost.Totals `json:"total"`
	Rows        []cost.Row  `json:"rows"`
}

// Cost implements `efk cost [--plan P] [--since S] [--by task|plan|role|model] [--json] [--dir D]`
// (read-only). The window end is always now, exclusive; --now is test-only.
func Cost(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk cost [--plan P] [--since YYYY-MM-DD|<n>d|<n>h] [--by task|plan|role|model] [--json] [--dir D]")
	fs := flag.NewFlagSet("cost", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	dir := dirFlag(fs)
	plan := fs.String("plan", "", "only this plan's tasks")
	since := fs.String("since", "", "window start (all time when omitted)")
	by := fs.String("by", "plan", "group by task|plan|role|model")
	asJSON := fs.Bool("json", false, "print JSON")
	nowFlag := fs.String("now", "", "RFC3339 time to treat as now (test-only)")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return usage
	}
	key := cost.Key(*by)
	if key == nil {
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
	now = now.Truncate(time.Second)
	var from *time.Time
	if *since != "" {
		t, ok := parseSince(*since, now)
		if !ok {
			return usage
		}
		from = &t
	}
	ctx := context.Background()
	s := store.Open(filepath.Clean(*dir), store.Options{})
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	var events []eventlog.Event
	err = s.Tail(ctx, 0, func(ev eventlog.Event) error { events = append(events, ev); return nil })
	if err != nil && !errors.Is(err, errPastHead) {
		return err
	}
	var runs []cost.Run
	for _, r := range cost.Collect(b, events, b.HeadSeq) {
		if (*plan == "" || r.PlanID == *plan) && cost.InWindow(r, from, &now) {
			runs = append(runs, r)
		}
	}
	rep := cost.Summarize(runs, key)
	if *asJSON {
		j := costJSON{To: costTS(now), By: *by, PriceTables: rep.PriceTables, Total: rep.Total, Rows: rep.Rows}
		if from != nil {
			f := costTS(*from)
			j.From = &f
		}
		return writeJSON(out, j)
	}
	line := func(k string, t cost.Totals) string {
		return fmt.Sprintf("%-32s $%.6f est.  in %d  out %d  cache-read %d  cache-write %d  runs %d  unpriced %d\n",
			k, t.CostUSD, t.InputTokens, t.OutputTokens, t.CacheReadTokens, t.CacheWriteTokens, t.Runs, t.UnpricedRuns)
	}
	var sb strings.Builder
	for _, r := range rep.Rows {
		sb.WriteString(line(r.Key, r.Totals))
	}
	sb.WriteString(line("TOTAL", rep.Total))
	fmt.Fprintf(&sb, "usage recorded for %d/%d runs\n", rep.Total.UsageRuns, rep.Total.TotalRuns)
	tables := "none"
	if len(rep.PriceTables) > 0 {
		tables = strings.Join(rep.PriceTables, ", ")
	}
	fmt.Fprintf(&sb, "Costs are estimates from token counts. Price table: %s\n", tables)
	_, err = io.WriteString(out, sb.String())
	return err
}

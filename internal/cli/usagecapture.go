package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/pricing"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/usage"
)

// maxStreamFile bounds the stream.ndjson read for usage (a larger file is not parsed).
const maxStreamFile = 64 << 20

// streamUsage parses <runDir>/stream.ndjson for a verified streaming harness.
func streamUsage(runDir, harnessID string) (usage.Record, bool) {
	if harnessID != "antigravity" && harnessID != "pi" {
		return usage.Record{}, false
	}
	b, err := readConfined(runDir, "stream.ndjson", maxStreamFile)
	if err != nil {
		return usage.Record{}, false
	}
	rec, err := usage.ParseStreamUsage(harnessID, bytes.NewReader(b))
	return rec, err == nil
}

// buildUsage turns the run's usage sources into the run_usage payload. Source precedence:
// <runDir>/usage.json (harness) or stream.ndjson (agy, pi) > result.json usage > none. Model: usage source, else the model
// on the run's claimed event, else "unknown" (unpriced). Pricing is EFK's own table.
func buildUsage(runDir, taskID, runID, role, claimedModel, harnessID string) eventlog.UsageData {
	hb, _ := os.ReadFile(filepath.Join(runDir, "usage.json"))
	var ru json.RawMessage
	if rb, err := os.ReadFile(filepath.Join(runDir, "result.json")); err == nil {
		var r struct {
			Usage json.RawMessage `json:"usage"`
		}
		if json.Unmarshal(rb, &r) == nil {
			ru = r.Usage
		}
	}
	rec := usage.Pick(hb, ru)
	if rec.Source != usage.SourceHarness { // harness file/stream > result.json usage > none
		if sr, ok := streamUsage(runDir, harnessID); ok {
			rec = sr
		}
	}
	d := eventlog.UsageData{TaskID: taskID, RunID: runID, Role: role, UsageSource: rec.Source}
	if ab, err := readConfined(runDir, "activity.json", maxActivityFile); err == nil {
		if a, err := usage.ReadActivity(ab); err == nil {
			d.Tools, d.Skills, d.ActivitySource, d.ActivityPartial = a.Tools, a.Skills, a.Source, a.Partial
		}
	}
	switch {
	case rec.Model != "":
		d.Model, d.ModelSource = rec.Model, "usage"
	case claimedModel != "":
		d.Model, d.ModelSource = claimedModel, "claimed"
	default:
		d.Model, d.ModelSource = "unknown", "unknown"
	}
	if rec.Source == usage.SourceNone {
		return d // tokens and cost absent: counted as unpriced
	}
	d.InputTokens, d.OutputTokens, d.CacheReadTokens, d.CacheWriteTokens = rec.InputTokens, rec.OutputTokens, rec.CacheReadTokens, rec.CacheWriteTokens
	if c := pricing.Cost(d.Model, pricing.Usage{InputTokens: rec.InputTokens, OutputTokens: rec.OutputTokens,
		CacheReadTokens: rec.CacheReadTokens, CacheWriteTokens: rec.CacheWriteTokens}); c != nil {
		d.CostUSD, d.PriceTable = c, pricing.TableID()
	}
	return d
}

// captureUsage records exactly one run_usage event for runID, after the worker process exited.
// A run that already has one is skipped (the reducer would refuse it anyway).
func captureUsage(ctx context.Context, s store.Store, runDir, taskID, runID string, errw io.Writer) {
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		if tx.Board.UsageRuns[runID] {
			return nil
		}
		t := tx.Board.Tasks[taskID]
		if t == nil {
			return nil
		}
		_, err := tx.Emit("run_usage", buildUsage(runDir, taskID, runID, t.Role, t.Model, t.Harness))
		return err
	})
	if err != nil {
		_, _ = fmt.Fprintf(errw, "efk: run_usage not recorded for %s: %v\n", runID, err)
	}
}

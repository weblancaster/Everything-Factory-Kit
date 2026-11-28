package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func seedClaimed(t *testing.T, model string) (store.Store, string) {
	t.Helper()
	t.Chdir(t.TempDir())
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	t.Cleanup(func() { _ = s.Close(ctx) })
	err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer"}); err != nil {
			return err
		}
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}, Model: model})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "r1")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return s, dir
}

func usageEvents(t *testing.T, s store.Store) []eventlog.UsageData {
	t.Helper()
	var out []eventlog.UsageData
	_ = s.Tail(context.Background(), 0, func(ev eventlog.Event) error {
		if ev.Type == "run_usage" {
			var d eventlog.UsageData
			_ = json.Unmarshal(ev.Data, &d)
			out = append(out, d)
		}
		return nil
	})
	return out
}

func TestCaptureUsageOncePerRunHarnessWins(t *testing.T) {
	s, dir := seedClaimed(t, "claude-sonnet-4")
	_ = os.WriteFile(filepath.Join(dir, "usage.json"), []byte(`{"input_tokens":1000000,"output_tokens":0,"model":"claude-opus-4"}`), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"summary":"x","usage":{"input_tokens":5,"output_tokens":5,"cost_usd":99,"source":"self"}}`), 0o644)
	captureUsage(context.Background(), s, dir, "t1", "r1", os.Stderr)
	captureUsage(context.Background(), s, dir, "t1", "r1", os.Stderr) // idempotent
	ev := usageEvents(t, s)
	if len(ev) != 1 {
		t.Fatalf("want 1 run_usage, got %d", len(ev))
	}
	d := ev[0]
	if d.UsageSource != "harness" || d.Model != "claude-opus-4" || d.ModelSource != "usage" || d.CostUSD == nil || *d.CostUSD != 15 || d.PriceTable == "" || d.Role != "engineer" {
		t.Fatalf("%+v", d)
	}
	// The reducer itself refuses a second event for the run.
	err := s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("run_usage", d)
		return err
	})
	if err == nil {
		t.Fatal("second run_usage for the run must be refused")
	}
}

func TestCaptureUsageModelResolutionAndUnpriced(t *testing.T) {
	// result usage, no model in it → claimed model; priced.
	s, dir := seedClaimed(t, "claude-sonnet-4")
	_ = os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"usage":{"input_tokens":0,"output_tokens":0,"source":"self"}}`), 0o644)
	captureUsage(context.Background(), s, dir, "t1", "r1", os.Stderr)
	d := usageEvents(t, s)[0]
	if d.UsageSource != "result" || d.ModelSource != "claimed" || d.CostUSD == nil || *d.CostUSD != 0 {
		t.Fatalf("priced zero: %+v", d)
	}
	// no usage anywhere, no claimed model → unknown, unpriced, cost null in JSON.
	s2, dir2 := seedClaimed(t, "")
	captureUsage(context.Background(), s2, dir2, "t1", "r1", os.Stderr)
	d2 := usageEvents(t, s2)[0]
	b, _ := json.Marshal(d2)
	if d2.UsageSource != "none" || d2.Model != "unknown" || d2.ModelSource != "unknown" || !strings.Contains(string(b), `"cost_usd":null`) {
		t.Fatalf("%+v %s", d2, b)
	}
}

func TestCaptureUsageNeverRecordsSentinelText(t *testing.T) {
	s, dir := seedClaimed(t, "claude-sonnet-4")
	_ = os.WriteFile(filepath.Join(dir, "usage.json"), []byte(`{"input_tokens":1,"output_tokens":1,"model":"SENTINEL-PROMPT text","transcript":"SENTINEL-PROMPT","auxiliary":{"by_task":{"x":{"note":"SENTINEL-PROMPT"}}}}`), 0o644)
	captureUsage(context.Background(), s, dir, "t1", "r1", os.Stderr)
	raw, err := os.ReadFile(filepath.Join(".factory", "events.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "SENTINEL") {
		t.Fatalf("sentinel leaked into events.jsonl")
	}
}

func TestTaskRunsOutcomeIgnoresRunUsage(t *testing.T) {
	s, dir := seedClaimed(t, "claude-sonnet-4")
	captureUsage(context.Background(), s, dir, "t1", "r1", os.Stderr)
	_, _, _, _, runs, err := taskRuns(context.Background(), s, "t1")
	if err != nil || len(runs) != 1 || runs[0].Outcome != "claimed" {
		t.Fatalf("%+v %v", runs, err)
	}
}

func TestCaptureUsageCarriesActivity(t *testing.T) {
	s, dir := seedClaimed(t, "m")
	_ = os.WriteFile(filepath.Join(dir, "usage.json"), []byte(`{"input_tokens":1,"output_tokens":1,"model":"m","session_id":"s-1"}`), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "activity.json"), []byte(`{"tools":{"terminal":2,"bad name":9},"skills":["ship-it"],"source":"hermes-session"}`), 0o600)
	captureUsage(context.Background(), s, dir, "t1", "r1", os.Stderr)
	ev := usageEvents(t, s)
	if len(ev) != 1 || ev[0].Tools["terminal"] != 2 || len(ev[0].Tools) != 1 || len(ev[0].Skills) != 1 || ev[0].Skills[0] != "ship-it" || ev[0].ActivitySource != "hermes-session" || ev[0].ActivityPartial {
		t.Fatalf("%+v", ev)
	}
}

func TestCaptureUsageIgnoresBadActivity(t *testing.T) {
	s, dir := seedClaimed(t, "m")
	_ = os.WriteFile(filepath.Join(dir, "activity.json"), []byte(`not json`), 0o600)
	captureUsage(context.Background(), s, dir, "t1", "r1", os.Stderr)
	ev := usageEvents(t, s)
	if len(ev) != 1 || ev[0].Tools != nil || ev[0].ActivitySource != "" || ev[0].UsageSource != "none" {
		t.Fatalf("%+v", ev)
	}
}

func TestCaptureUsageCarriesPartialActivity(t *testing.T) {
	s, dir := seedClaimed(t, "m")
	_ = os.WriteFile(filepath.Join(dir, "activity.json"), []byte(`{"tools":{"terminal":1},"source":"hermes-session","partial":true}`), 0o600)
	captureUsage(context.Background(), s, dir, "t1", "r1", os.Stderr)
	ev := usageEvents(t, s)
	if len(ev) != 1 || !ev[0].ActivityPartial || ev[0].Tools["terminal"] != 1 {
		t.Fatalf("%+v", ev)
	}
}

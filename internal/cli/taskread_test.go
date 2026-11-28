package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func TestTaskShowAndLog(t *testing.T) {
	workSetup(t, "")
	Register("task", TaskAdd(effect.NewRegistry()))
	queue(t, "p.a", "p.b")
	emitT(t,
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.a", RunID: "r1"}}),
		em("submitted", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.a", RunID: "r1"}}),
		em("verified_fail", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.a", RunID: "r1"}, ErrorCode: "GATE_FAILED"}),
		em("requeued", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.a", RunID: "r1"}}),
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.a", RunID: "r2"}}),
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "p.b", RunID: "r9"}}),
	)
	c, out, e := run(t, nil, "task", "show", "p.a")
	if c != 0 {
		t.Fatal(e)
	}
	var sh struct {
		ID, Status, LastError string
		Attempt               int
		Runs                  []taskRun
	}
	var raw map[string]json.RawMessage
	_ = json.Unmarshal([]byte(out), &raw)
	for _, k := range []string{"id", "status", "attempt", "last_error", "runs"} {
		if _, ok := raw[k]; !ok {
			t.Fatalf("missing %s: %s", k, out)
		}
	}
	_ = json.Unmarshal([]byte(out), &sh)
	if sh.ID != "p.a" || sh.Status != "claimed" || len(sh.Runs) != 2 || sh.Runs[0].RunID != "r1" || sh.Runs[0].Outcome != "requeued" || sh.Runs[1].Outcome != "claimed" || !strings.HasSuffix(sh.Runs[0].StartedAt, "Z") {
		t.Fatalf("%s", out)
	}
	if c, _, e := run(t, nil, "task", "show", "nope"); c == 0 || !strings.Contains(e, "TASK_NOT_FOUND") {
		t.Fatalf("%d %s", c, e)
	}
	// no runs yet
	if c, out, _ := run(t, nil, "task", "show", "p.c"); c == 0 {
		t.Fatalf("unknown p.c: %s", out)
	}

	rd := filepath.Join(".factory", "runs", "r1")
	_ = os.MkdirAll(rd, 0o755)
	big := strings.Repeat("a", 44*1024) + strings.Repeat("b", 256*1024)
	_ = os.WriteFile(filepath.Join(rd, "worker.log"), []byte(big), 0o600)
	_ = os.WriteFile(filepath.Join(rd, "result.json"), []byte(`{"summary":"ok"}`), 0o600)
	c, out, e = run(t, nil, "task", "log", "p.a", "--run", "r1")
	if c != 0 {
		t.Fatal(e)
	}
	var lg struct {
		RunID     string          `json:"run_id"`
		WorkerLog string          `json:"worker_log"`
		Result    json.RawMessage `json:"result"`
		Truncated bool            `json:"truncated"`
	}
	_ = json.Unmarshal([]byte(out), &lg)
	if lg.RunID != "r1" || len(lg.WorkerLog) != MaxTaskLogBytes || !lg.Truncated || strings.Contains(lg.WorkerLog, "a") || !strings.Contains(string(lg.Result), "ok") {
		t.Fatalf("log: %d truncated=%v run=%s", len(lg.WorkerLog), lg.Truncated, lg.RunID)
	}
	// latest run (r2) has no log files yet
	_, out, _ = run(t, nil, "task", "log", "p.a")
	_ = json.Unmarshal([]byte(out), &lg)
	if lg.RunID != "r2" || lg.WorkerLog != "" || lg.Truncated || string(lg.Result) != "null" {
		t.Fatalf("%s", out)
	}
	// a run of another task, a traversal, and an unknown task are refused
	for _, a := range [][]string{{"p.a", "--run", "r9"}, {"p.a", "--run", "../r1"}} {
		if c, _, e := run(t, nil, append([]string{"task", "log"}, a...)...); c == 0 || !strings.Contains(e, "RUN_NOT_FOUND") {
			t.Fatalf("%v: %d %s", a, c, e)
		}
	}
	if c, _, e := run(t, nil, "task", "log", "nope"); c == 0 || !strings.Contains(e, "TASK_NOT_FOUND") {
		t.Fatalf("%d %s", c, e)
	}
	// honours --dir
	if c, _, e := run(t, nil, "task", "show", "p.a", "--dir", filepath.Join(t.TempDir(), "x")); c == 0 || !strings.Contains(e, "TASK_NOT_FOUND") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestTaskShowGateCached(t *testing.T) {
	workSetup(t, "")
	Register("task", TaskAdd(effect.NewRegistry()))
	queue(t, "p.a", "p.b")
	ref := func(r string) eventlog.TaskRef {
		if r == "r2" {
			return eventlog.TaskRef{TaskID: "p.b", RunID: r}
		}
		return eventlog.TaskRef{TaskID: "p.a", RunID: r}
	}
	emitT(t,
		em("claimed", eventlog.RunData{TaskRef: ref("r1")}),
		em("submitted", eventlog.RunData{TaskRef: ref("r1")}),
		em("verified_pass", eventlog.RunData{TaskRef: ref("r1"), GateCached: map[string]string{"test": "r0", "lint": "r0"}}),
		em("claimed", eventlog.RunData{TaskRef: ref("r2")}),
		em("submitted", eventlog.RunData{TaskRef: ref("r2")}),
		em("verified_pass", eventlog.RunData{TaskRef: ref("r2")}),
	)
	show := func(id string) (string, []taskRun, []map[string]json.RawMessage) {
		c, out, e := run(t, nil, "task", "show", id)
		if c != 0 {
			t.Fatal(e)
		}
		var sh struct{ Runs []taskRun }
		var raw struct{ Runs []map[string]json.RawMessage }
		_ = json.Unmarshal([]byte(out), &sh)
		_ = json.Unmarshal([]byte(out), &raw)
		return out, sh.Runs, raw.Runs
	}
	out, runs, _ := show("p.a")
	if len(runs) != 1 || len(runs[0].GateCached) != 2 || runs[0].GateCached["test"] != "r0" || runs[0].GateCached["lint"] != "r0" {
		t.Fatalf("%s", out)
	}
	out, runs, raw := show("p.b")
	if len(runs) != 1 || runs[0].GateCached != nil {
		t.Fatalf("%s", out)
	}
	if _, ok := raw[0]["gate_cached"]; ok {
		t.Fatalf("gate_cached must be absent: %s", out)
	}
}

func TestTaskRunsUsageFields(t *testing.T) {
	dir := costSeed(t, []costEv{
		queued(costNow, "p.a", "p", "engineer"),
		claimed(costNow, "p.a", "r1"), {costNow, "submitted", ref("p.a", "r1")},
		usageEv(costNow, "p.a", "r1", "m", "harness", f64(0), 7, 0, "T1"), // submitted -> run_usage -> verified_pass
		{costNow, "verified_pass", ref("p.a", "r1")},
		queued(costNow, "p.b", "p", "engineer"), claimed(costNow, "p.b", "r2"),
	})
	s := store.Open(dir, store.Options{})
	defer func() { _ = s.Close(context.Background()) }()
	_, _, _, _, runs, err := taskRuns(context.Background(), s, "p.a")
	_, _, _, _, runs2, err2 := taskRuns(context.Background(), s, "p.b")
	if err != nil || err2 != nil || len(runs) != 1 || len(runs2) != 1 {
		t.Fatalf("%+v %v", runs, err)
	}
	r := runs[0]
	if r.Outcome != "verified_pass" || r.Model != "m" || r.UsageSource != "harness" || r.PriceTable != "T1" || r.CostUSD == nil || *r.CostUSD != 0 || *r.InputTokens != 7 || *r.CacheWriteTokens != 2 {
		t.Fatalf("%+v", r)
	}
	raw, _ := json.Marshal(runs2[0])
	if runs2[0].Outcome != "claimed" || strings.Contains(string(raw), "cost_usd") || strings.Contains(string(raw), "tokens") {
		t.Fatalf("%s", raw)
	}
}

func TestTaskRunsActivityFields(t *testing.T) {
	act := eventlog.UsageData{TaskID: "p.a", RunID: "r1", Model: "m", ModelSource: "usage", UsageSource: "harness",
		Tools: map[string]int{"terminal": 2}, Skills: []string{"ship-it"}, ActivitySource: "hermes-session", ActivityPartial: true}
	dir := costSeed(t, []costEv{
		queued(costNow, "p.a", "p", "engineer"), claimed(costNow, "p.a", "r1"), {costNow, "run_usage", act},
		queued(costNow, "p.b", "p", "engineer"), claimed(costNow, "p.b", "r2"),
	})
	s := store.Open(dir, store.Options{})
	defer func() { _ = s.Close(context.Background()) }()
	_, _, _, _, runs, err := taskRuns(context.Background(), s, "p.a")
	_, _, _, _, runs2, err2 := taskRuns(context.Background(), s, "p.b")
	if err != nil || err2 != nil || len(runs) != 1 || len(runs2) != 1 {
		t.Fatalf("%+v %v %v", runs, err, err2)
	}
	raw, _ := json.Marshal(runs[0])
	for _, k := range []string{`"tools":{"terminal":2}`, `"skills":["ship-it"]`, `"activity_source":"hermes-session"`, `"activity_partial":true`} {
		if !strings.Contains(string(raw), k) {
			t.Fatalf("missing %s in %s", k, raw)
		}
	}
	raw2, _ := json.Marshal(runs2[0])
	for _, k := range []string{"tools", "skills", "activity_"} {
		if strings.Contains(string(raw2), k) {
			t.Fatalf("%s present without activity: %s", k, raw2)
		}
	}
}

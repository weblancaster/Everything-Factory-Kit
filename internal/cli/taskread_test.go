package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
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

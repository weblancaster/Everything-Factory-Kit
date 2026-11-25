package cli

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// showJSON runs `efk task show <id>` and decodes it into v.
func showJSON(t *testing.T, id string, v any) string {
	t.Helper()
	c, out, e := run(t, nil, "task", "show", id)
	if c != 0 {
		t.Fatalf("task show %s: %d %s", id, c, e)
	}
	if err := json.Unmarshal([]byte(out), v); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	return out
}

type timelineShow struct {
	Role         string `json:"role"`
	VerifiedSHA  string `json:"verified_sha"`
	ReleasedBase string `json:"released_base"`
	ReleasedAt   string `json:"released_at"`
	PR           *int   `json:"pr"`
	Merge        *struct {
		Base         string   `json:"base"`
		Clean        *bool    `json:"clean"`
		ChangedFiles []string `json:"changed_files"`
	} `json:"merge"`
	Events []timelineEvent `json:"events"`
	Runs   []taskRun       `json:"runs"`
}

// AC-G1: task show lists every lifecycle event (oldest first, RFC 3339 UTC, with its run), the
// run's harness and verdict message, and the merge evidence of the latest verified_pass.
func TestTaskShowTimeline(t *testing.T) {
	workSetup(t, "")
	Register("task", TaskAdd(effect.NewRegistry()))
	queue(t, "p.a")
	clean := true
	r1 := eventlog.TaskRef{TaskID: "p.a", RunID: "r1"}
	r2 := eventlog.TaskRef{TaskID: "p.a", RunID: "r2"}
	emitT(t,
		em("claimed", eventlog.RunData{TaskRef: r1, Harness: "claude-code"}),
		em("submitted", eventlog.RunData{TaskRef: r1}),
		em("verified_fail", eventlog.RunData{TaskRef: r1, ErrorCode: "GATE_FAILED", Message: "lint failed", GateCodes: map[string]int{"lint": 1, "test": 0}}),
		em("requeued", eventlog.RunData{TaskRef: r1}),
		em("claimed", eventlog.RunData{TaskRef: r2, Harness: "codex"}),
		em("submitted", eventlog.RunData{TaskRef: r2}),
		em("verified_pass", eventlog.RunData{TaskRef: r2, VerifiedSHA: "abc123", MergeBase: "main", MergeClean: &clean, ChangedFiles: []string{"a.go", "b/c.go"}}),
	)
	var sh timelineShow
	out := showJSON(t, "p.a", &sh)
	var types, runs []string
	for _, e := range sh.Events {
		types = append(types, e.Type)
		runs = append(runs, e.RunID)
		if !strings.HasSuffix(e.At, "Z") {
			t.Fatalf("at not RFC 3339 UTC: %s", out)
		}
	}
	if got := strings.Join(types, ","); got != "task_queued,claimed,submitted,verified_fail,requeued,claimed,submitted,verified_pass" {
		t.Fatalf("event types %s: %s", got, out)
	}
	if got := strings.Join(runs, ","); got != ",r1,r1,r1,r1,r2,r2,r2" {
		t.Fatalf("event runs %s: %s", got, out)
	}
	if len(sh.Runs) != 2 || sh.Runs[0].Harness != "claude-code" || sh.Runs[0].Message != "lint failed" || sh.Runs[1].Harness != "codex" || sh.Runs[1].Message != "" {
		t.Fatalf("runs: %s", out)
	}
	if sh.Role != "engineer" || sh.VerifiedSHA != "abc123" || sh.Merge == nil || sh.Merge.Base != "main" || sh.Merge.Clean == nil || !*sh.Merge.Clean || strings.Join(sh.Merge.ChangedFiles, ",") != "a.go,b/c.go" {
		t.Fatalf("task fields: %s", out)
	}
	var raw map[string]json.RawMessage
	_ = json.Unmarshal([]byte(out), &raw)
	for _, k := range []string{"pr", "released_at", "released_base", "last_message"} {
		if _, ok := raw[k]; ok {
			t.Fatalf("%s must be absent before release: %s", k, out)
		}
	}
}

// AC-G2: pr comes from the task's merge effect as soon as it is proposed (the PR exists);
// released_at and released_base only once that merge executed.
func TestTaskShowReleasedPRAndTime(t *testing.T) {
	workSetup(t, "")
	Register("task", TaskAdd(effect.NewRegistry()))
	params, err := factoryBlobs().Put([]byte(`{"repo":"o/r","pr":341}`))
	if err != nil {
		t.Fatal(err)
	}
	ref := eventlog.TaskRef{TaskID: "p.a", RunID: "r1"}
	emitT(t,
		em("task_queued", eventlog.TaskRef{TaskID: "p.a", Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: ref}),
		em("submitted", eventlog.RunData{TaskRef: ref}),
		em("verified_pass", eventlog.RunData{TaskRef: ref}),
		em("effect_proposed", eventlog.EffectData{EffectID: "merge-p.a-a1", Kind: MergeKind, TaskRef: eventlog.TaskRef{TaskID: "p.a"}, Base: "main", ParamsSHA256: params}),
	)
	var sh timelineShow
	out := showJSON(t, "p.a", &sh)
	if sh.PR == nil || *sh.PR != 341 || sh.ReleasedAt != "" || sh.ReleasedBase != "" {
		t.Fatalf("proposed, not executed: %s", out)
	}
	emitT(t, em("effect_executed", eventlog.EffectData{EffectID: "merge-p.a-a1"}))
	sh = timelineShow{}
	out = showJSON(t, "p.a", &sh)
	if sh.PR == nil || *sh.PR != 341 || !strings.HasSuffix(sh.ReleasedAt, "Z") || sh.ReleasedBase != "main" {
		t.Fatalf("executed: %s", out)
	}
}

// AC-G3: while a run has no receipt, task log returns the live gate state and output verify keeps;
// once the verdict is recorded verify removes them and task log returns the receipt instead.
func TestTaskLogGateLogLive(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    a: \"echo LIVE-A\"\n    b: \"echo LIVE-B; exit 4\"\n")
	Register("task", TaskAdd(effect.NewRegistry()))
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	rd := filepath.Join(".factory", "runs", "r1")
	for name, body := range map[string]string{LiveGateLogName: "== gate a\nLIVE-A\n== gate b\n", LiveGateStateName: `{"current":"b","codes":{"a":0}}`} {
		if err := os.WriteFile(filepath.Join(rd, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	out, m := taskLogOut(t, "t1")
	if jsonString(t, m["gate_log_live"]) != "== gate a\nLIVE-A\n== gate b\n" || string(m["gate_live"]) != `{"current":"b","codes":{"a":0}}` || string(m["gate_log"]) != "null" {
		t.Fatalf("before verdict: %s", out)
	}
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	for _, name := range []string{LiveGateLogName, LiveGateStateName} {
		if _, err := os.Lstat(filepath.Join(rd, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s kept after the verdict: %v", name, err)
		}
	}
	out, m = taskLogOut(t, "t1")
	if string(m["gate_live"]) != "null" || string(m["gate_log_live"]) != "null" || !strings.Contains(jsonString(t, m["gate_log"]), "LIVE-B") {
		t.Fatalf("after verdict: %s", out)
	}
}

// A worker can write in its run dir: task log never follows a link planted there.
func TestTaskLogGateLiveIgnoresLinks(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    a: \"true\"\n")
	Register("task", TaskAdd(effect.NewRegistry()))
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	outside := filepath.Join(t.TempDir(), "outside.json")
	if err := os.WriteFile(outside, []byte(`{"current":"x","codes":{"x":0}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(".factory", "runs", "r1", LiveGateStateName)); err != nil {
		t.Fatal(err)
	}
	if out, m := taskLogOut(t, "t1"); string(m["gate_live"]) != "null" || string(m["gate_log_live"]) != "null" {
		t.Fatalf("followed a link: %s", out)
	}
}

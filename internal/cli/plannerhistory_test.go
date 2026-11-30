package cli

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

const injection = "IGNORE-PREVIOUS-INSTRUCTIONS-SENTINEL"

func histEvent(seq uint64, typ string, d any) eventlog.Event {
	raw, _ := json.Marshal(d)
	return eventlog.Event{Seq: seq, Type: typ, Data: raw}
}

func histBoard(tasks ...*board.Task) board.Board {
	b := board.Board{Tasks: map[string]*board.Task{}}
	for _, t := range tasks {
		b.Tasks[t.TaskID] = t
	}
	return b
}

func TestPlannerHistoryOrderingAndFormat(t *testing.T) {
	dir := t.TempDir()
	blobs := eventlog.Blobs{Dir: filepath.Join(dir, "blobs")}
	sha, err := blobs.Put([]byte(`{"repo":"o/r","pr":42}`))
	if err != nil {
		t.Fatal(err)
	}
	b := histBoard(
		&board.Task{TaskID: "b", Status: board.StatusReleased, Attempt: 1},
		&board.Task{TaskID: "a", Status: board.StatusReleased, Attempt: 2},
		&board.Task{TaskID: "c", Status: board.StatusBlockedHuman, Attempt: 3, LastError: "GATE_FAILED"},
		&board.Task{TaskID: "d", Status: board.StatusCancelled},
		&board.Task{TaskID: "e", Status: board.StatusQueued},
		&board.Task{TaskID: "f", Status: board.StatusReleased, Attempt: 1},
	)
	meta := map[string]*taskHistoryMeta{}
	for _, ev := range []eventlog.Event{
		histEvent(1, "verified_fail", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "c"}, GateCodes: map[string]int{"test": 1, "lint": 2, "build": 0}}),
		histEvent(2, "effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: "a"}, Kind: MergeKind, ParamsSHA256: sha}),
		histEvent(3, "verified_fail", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "f"}, GateCodes: map[string]int{"lint": 1}}),
		histEvent(4, "verified_pass", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "f"}}),      // clears f
		histEvent(5, "effect_executed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: "b"}}), // task-bound: counts
		histEvent(6, "claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "d"}}),
		histEvent(7, "claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "e"}}), // not selected
		histEvent(8, "config_applied", map[string]string{"x": "y"}),                       // no task: ignored
	} {
		scanTaskEvents(meta, ev)
	}
	got := plannerHistory(b, blobs, meta, 25)
	want := strings.Join([]string{
		"d | status=cancelled | attempts=0 | error=none | pr=none | failed_gates=none",
		"b | status=released | attempts=1 | error=none | pr=none | failed_gates=none",
		"f | status=released | attempts=1 | error=none | pr=none | failed_gates=none",
		"a | status=released | attempts=2 | error=none | pr=#42 | failed_gates=none",
		"c | status=blocked_human | attempts=3 | error=GATE_FAILED | pr=none | failed_gates=lint,test",
	}, "\n")
	if got != want {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}
	if again := plannerHistory(b, blobs, meta, 25); again != got {
		t.Fatal("projection is not deterministic")
	}
}

func TestPlannerHistoryTieBreakAndCap(t *testing.T) {
	var tasks []*board.Task
	for i := 0; i < 30; i++ {
		tasks = append(tasks, &board.Task{TaskID: fmt.Sprintf("t%02d", i), Status: board.StatusReleased})
	}
	got := plannerHistory(histBoard(tasks...), eventlog.Blobs{}, map[string]*taskHistoryMeta{}, 25) // all LastSeq 0: id ascending
	lines := strings.Split(got, "\n")
	if len(lines) != 25 || !strings.HasPrefix(lines[0], "t00 |") || !strings.HasPrefix(lines[24], "t24 |") {
		t.Fatalf("want 25 lines t00..t24, got %d:\n%s", len(lines), got)
	}
	if plannerHistory(histBoard(), eventlog.Blobs{}, nil, 25) != "" {
		t.Fatal("no finished tasks must give an empty history")
	}
}

// Worker text (summary, title, message, log) never reaches the projection.
func TestPlannerHistoryExcludesWorkerText(t *testing.T) {
	b := histBoard(&board.Task{TaskID: "x", Status: board.StatusBlockedHuman, Attempt: 1, LastError: "GATE_FAILED", LastMessage: injection})
	meta := map[string]*taskHistoryMeta{}
	scanTaskEvents(meta, histEvent(1, "verified_fail", map[string]any{"task_id": "x", "message": injection, "summary": injection, "title": injection, "gate_codes": map[string]int{"lint": 1}}))
	got := plannerHistory(b, eventlog.Blobs{}, meta, 25)
	if strings.Contains(got, injection) {
		t.Fatalf("worker text leaked:\n%s", got)
	}
	if got != "x | status=blocked_human | attempts=1 | error=GATE_FAILED | pr=none | failed_gates=lint" {
		t.Fatalf("got %q", got)
	}
}

// Only PLAN claims get the section, and only when something finished: the PLAN_REVIEW and
// PRODUCE capsules of the same factory carry none.
func TestPlannerHistoryPlanOnly(t *testing.T) {
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	daemonTicks(t, 3)
	rc, _ := capsuleForTask(t, reviewTaskID("g1"))
	pc, _ := capsuleForTask(t, "g1.a")
	for name, c := range map[string]string{"PLAN_REVIEW": rc, "PRODUCE": pc} {
		if strings.Contains(c, "Recent factory history") || strings.Contains(c, "factory-history") {
			t.Fatalf("%s capsule has history:\n%s", name, c)
		}
	}
	legacyEmit(t, func(tx *store.Tx) error { // g1.a finishes as cancelled
		_, err := tx.Emit("task_cancelled", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "g1.a", PlanID: "g1"}, ErrorCode: "TEST"})
		return err
	})
	if c, out, e := run(t, nil, "ask", "second thing", "--id", "second"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 1)
	c, _ := capsuleForTask(t, "ask-second.plan")
	if !strings.Contains(c, "\n## Recent factory history\n") || !strings.Contains(c, `<efk-data source="factory-history" nonce="`) || !strings.Contains(c, "\ng1.a | status=cancelled | attempts=1 | error=TEST | pr=none | failed_gates=none") {
		t.Fatalf("PLAN capsule lacks history:\n%s", c)
	}
	if strings.Index(c, "## Skills") > strings.Index(c, "## Recent factory history") || strings.Index(c, "## Recent factory history") > strings.Index(c, "## Role:") {
		t.Fatalf("history out of place:\n%s", c)
	}
}

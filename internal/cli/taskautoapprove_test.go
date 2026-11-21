package cli

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func aaSetup(t *testing.T) {
	t.Helper()
	t.Chdir(t.TempDir())
	withTTY(t, false)
	Register("task", TaskAdd(effect.NewRegistry()))
	Register("board", Board)
	aaEmit(t, "task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer"})
}

func aaEmit(t *testing.T, typ string, data any) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit(typ, data)
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func aaEvents(t *testing.T) int {
	t.Helper()
	n := 0
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(context.Background()) }()
	_ = s.Tail(context.Background(), 0, func(ev eventlog.Event) error {
		if ev.Type == "task_auto_approve_set" {
			n++
		}
		return nil
	})
	return n
}

func aaPreview(t *testing.T, args ...string) map[string]any {
	t.Helper()
	c, out, e := run(t, map[string]string{"EFK_RUN_ID": unset}, append([]string{"task", "auto-approve"}, args...)...)
	if c != 0 {
		t.Fatalf("preview %v: %d %s", args, c, e)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(out), &m); err != nil {
		t.Fatal(err, out)
	}
	return m
}

func aaTask(t *testing.T) board.Task {
	t.Helper()
	b, err := store.Open(".factory", store.Options{}).Board(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return *b.Tasks["t1"]
}

func TestTaskAutoApprovePreviewEmitsNothing(t *testing.T) {
	aaSetup(t)
	m := aaPreview(t, "t1", "on", "--up-to", "irreversible")
	if m["closed"] != false || m["enabled"] != true || m["ceiling"] != "irreversible" || m["token"] == nil || m["token"] == "" {
		t.Fatalf("%v", m)
	}
	for _, k := range []string{"what", "self_approve_applied", "kinds_forced_false", "next"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("missing %s: %v", k, m)
		}
	}
	// --via app without --confirm is still only a preview.
	aaPreview(t, "t1", "on", "--via", "app")
	if aaEvents(t) != 0 || aaTask(t).AutoApprove.Enabled {
		t.Fatal("preview must not emit")
	}
	if c, _, e := run(t, nil, "task", "auto-approve", "nope", "on"); c == 0 || !strings.Contains(e, "TASK_NOT_FOUND") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestTaskAutoApproveConfirmOnOff(t *testing.T) {
	aaSetup(t)
	tok := aaPreview(t, "t1", "on")["token"].(string)
	if c, _, e := run(t, nil, "task", "auto-approve", "t1", "on", "--confirm", tok, "--quote", "yes do it"); c != 0 {
		t.Fatalf("%d %s", c, e)
	}
	a := aaTask(t)
	if !a.AutoApprove.Enabled || a.AutoApprove.Ceiling != "reversible" || a.AutoApproveSeq != 1 || a.AutoApproveCeiling != "reversible" {
		t.Fatalf("%+v", a)
	}
	// stale: seq bumped
	if c, _, e := run(t, nil, "task", "auto-approve", "t1", "on", "--confirm", tok, "--quote", "again"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("stale: %d %s", c, e)
	}
	off := aaPreview(t, "t1", "off")["token"].(string)
	if c, _, e := run(t, nil, "task", "auto-approve", "t1", "off", "--confirm", off, "--via", "app"); c != 0 {
		t.Fatalf("%d %s", c, e)
	}
	if a := aaTask(t); a.AutoApprove.Enabled || a.AutoApproveCeiling != "" || a.AutoApproveSeq != 2 {
		t.Fatalf("%+v", a)
	}
}

func TestTaskAutoApproveRefusals(t *testing.T) {
	aaSetup(t)
	if c, _, e := run(t, nil, "task", "auto-approve", "t1", "on", "--up-to", "bogus"); c != 2 || !strings.Contains(e, "USAGE") {
		t.Fatalf("%d %s", c, e)
	}
	tok := aaPreview(t, "t1", "on", "--up-to", "irreversible")["token"].(string)
	if c, _, e := run(t, nil, "task", "auto-approve", "t1", "on", "--up-to", "financial", "--confirm", tok, "--quote", "x"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("other ceiling: %d %s", c, e)
	}
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": "r1"}, "task", "auto-approve", "t1", "on", "--up-to", "irreversible", "--confirm", tok, "--quote", "x"); c == 0 || !strings.Contains(e, "APPROVAL_FROM_WORKER") {
		t.Fatalf("agent: %d %s", c, e)
	}
	if aaEvents(t) != 0 {
		t.Fatal("refusals must not emit")
	}
}

func TestTaskAutoApproveClosedTask(t *testing.T) {
	aaSetup(t)
	tok := aaPreview(t, "t1", "on")["token"].(string)
	aaEmit(t, "task_cancelled", eventlog.TaskRef{TaskID: "t1"})
	m := aaPreview(t, "t1", "on")
	if m["closed"] != true || m["token"] != nil || !strings.Contains(m["next"].(string), "closed") && !strings.Contains(m["next"].(string), "cancelled") {
		t.Fatalf("%v", m)
	}
	if c, _, e := run(t, nil, "task", "auto-approve", "t1", "on", "--confirm", tok, "--quote", "x"); c == 0 || !strings.Contains(e, "TASK_CLOSED") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestTaskAutoApproveShowAndBoardShape(t *testing.T) {
	aaSetup(t)
	_, out, _ := run(t, nil, "task", "show", "t1")
	if !strings.Contains(out, `"auto_approve":{"closed":false,"ceiling":"","enabled":false`) && !strings.Contains(out, `"auto_approve"`) {
		t.Fatal(out)
	}
	_, bout, _ := run(t, nil, "board")
	if strings.Contains(bout, "auto_approve_ceiling") {
		t.Fatalf("omitted when off: %s", bout)
	}
	tok := aaPreview(t, "t1", "on", "--up-to", "financial")["token"].(string)
	if c, _, e := run(t, nil, "task", "auto-approve", "t1", "on", "--up-to", "financial", "--confirm", tok, "--quote", "ok"); c != 0 {
		t.Fatal(e)
	}
	_, out, _ = run(t, nil, "task", "show", "t1")
	var show struct {
		AutoApprove struct {
			Enabled bool   `json:"enabled"`
			Ceiling string `json:"ceiling"`
			SetBy   string `json:"set_by"`
			SetAt   string `json:"set_at"`
			Closed  *bool  `json:"closed"`
		} `json:"auto_approve"`
	}
	if err := json.Unmarshal([]byte(out), &show); err != nil {
		t.Fatal(err)
	}
	a := show.AutoApprove
	if !a.Enabled || a.Ceiling != "financial" || a.SetBy == "" || a.SetAt == "" || a.Closed == nil || *a.Closed {
		t.Fatalf("%+v", a)
	}
	_, bout, _ = run(t, nil, "board")
	if !strings.Contains(bout, `"auto_approve_ceiling":"financial"`) {
		t.Fatal(bout)
	}
}

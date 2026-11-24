package cli

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

// AC6: the events the daemon writes carry actor.session daemon:<pid>; the human's CLI events
// carry none, including a CLI verb run after a daemon verb returned in the same process.
// AC7: the daemon's policy execution records approved_via "policy" and `efk approvals --self`
// does not list it.
func TestDaemonEventsCarrySession(t *testing.T) {
	reg, _ := daemonSetup(t, "AUTO")
	Register("task", TaskAdd(reg))
	Register("approvals", Approvals)
	rec := fakeGHBin(t, floorGH)
	for i := 0; i < 3 && task(t, "p.a").Status != board.StatusReleased; i++ {
		if c, out, e := run(t, human, "daemon", "--once"); c != 0 {
			t.Fatalf("%d %s %s", c, out, e)
		}
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusReleased {
		t.Fatalf("%+v %s", tk, ghLog(t, rec))
	}
	if daemonSession != "" {
		t.Fatalf("session still set after the daemon verb returned: %q", daemonSession)
	}
	if c, out, e := run(t, human, "task", "add", "after", "a task added from the CLI after the daemon ran"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	daemon := fmt.Sprintf("daemon:%d", os.Getpid())
	seen := map[string]int{}
	for _, ev := range events(t) {
		var d struct {
			TaskID     string `json:"task_id"`
			PlanID     string `json:"plan_id"`
			EffectID   string `json:"effect_id"`
			Attempting bool   `json:"attempting"`
		}
		_ = json.Unmarshal(ev.Data, &d)
		var want, what string
		switch {
		case ev.Type == "claimed":
			want, what = daemon, "daemon claimed"
		case ev.Type == "effect_approved" && d.EffectID == mergeA1 && d.Attempting:
			want, what = daemon, "daemon effect_approved"
		case ev.Type == "plan_added" && d.PlanID == "p":
			want, what = "", "CLI plan add"
		case ev.Type == "task_queued" && d.TaskID == "after.do":
			want, what = "", "CLI task add after the daemon"
		default:
			continue
		}
		if ev.Actor.Kind != "human" || ev.Actor.Session != want {
			t.Errorf("%s (seq %d %s): actor %+v, want session %q", what, ev.Seq, ev.Type, ev.Actor, want)
		}
		seen[what]++
	}
	if len(seen) != 4 {
		t.Fatalf("events not found: %v", seen)
	}
	if _, d := attemptOf(t, mergeA1); d.ApprovedVia != "policy" || d.Basis != policy.BasisTier {
		t.Fatalf("%+v", d)
	}
	if c, out, e := run(t, human, "approvals", "--self"); c != 0 || out != "" {
		t.Fatalf("approvals --self lists policy executions: %d %q %s", c, out, e)
	}
}

// AC7, D6: the new log fields change no board state. The A3(c) case (grant before proposal,
// REVIEWED floor), released by the daemon so every new field is present, folds through
// board.Apply to the same board as the log an older binary reads: actor.session stripped
// everywhere, approved_via and basis stripped from attempting effect_approved events.
func TestPolicyFieldsFoldLikeOlderLog(t *testing.T) {
	floorRig(t, "REVIEWED", "REVIEWED")
	grantAutoApprove(t, "p.a")
	if c, out, e := run(t, human, "daemon", "--once"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusReleased {
		t.Fatalf("%+v", tk)
	}
	sessions, policies := 0, 0
	older := func(ev eventlog.Event) eventlog.Event {
		if ev.Actor.Session != "" {
			sessions++
			ev.Actor.Session = ""
		}
		var m map[string]any
		if ev.Type != "effect_approved" || json.Unmarshal(ev.Data, &m) != nil || m["attempting"] != true {
			return ev
		}
		if m["approved_via"] == "policy" && m["basis"] == policy.BasisTaskGrant {
			policies++
		}
		delete(m, "approved_via")
		delete(m, "basis")
		ev.Data, _ = json.Marshal(m)
		return ev
	}
	now, old := board.New(), board.New()
	for _, ev := range events(t) {
		if err := board.Apply(&now, ev); err != nil {
			t.Fatal(err)
		}
		if err := board.Apply(&old, older(ev)); err != nil {
			t.Fatal(err)
		}
	}
	if sessions == 0 || policies != 1 {
		t.Fatalf("the log lacks the new fields: sessions=%d policy approvals=%d", sessions, policies)
	}
	if !reflect.DeepEqual(now, old) {
		a, _ := json.Marshal(now)
		b, _ := json.Marshal(old)
		t.Fatalf("boards differ:\n%s\n%s", a, b)
	}
}

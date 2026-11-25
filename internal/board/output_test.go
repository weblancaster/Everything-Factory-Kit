package board

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// A held folder output leaves verified_pass for verified_fail only through a human's
// OUTPUT_REJECTED: it clears the verified sha, honours max_attempts, and any other code, an agent
// or an import is refused.
func TestOutputRejectedMove(t *testing.T) {
	rejected := func(attempt, max int, code string, actor eventlog.Actor) (Board, error) {
		b := boardWithTask(StatusVerifiedPass, attempt)
		b.Tasks["t1"].VerifiedSHA = "abc"
		b.Tasks["t1"].Merge = &MergeEvidence{Base: "main"}
		e := ev(10, "verified_fail", eventlog.RunData{TaskRef: task("t1"), ErrorCode: code, Message: "output outputs/w/x rejected: wrong", MaxAttempts: max})
		e.Actor = actor
		return Reduce(b, e)
	}
	human := eventlog.Actor{Kind: "human", ID: "u"}
	got, err := rejected(1, 2, OutputRejected, human)
	if err != nil {
		t.Fatal(err)
	}
	tk := got.Tasks["t1"]
	if tk.Status != StatusVerifiedFail || tk.VerifiedSHA != "" || tk.Merge != nil || tk.LastError != OutputRejected || !strings.Contains(tk.LastMessage, "wrong") {
		t.Fatalf("%+v", tk)
	}
	if got, err := rejected(2, 2, OutputRejected, human); err != nil || got.Tasks["t1"].Status != StatusBlockedHuman {
		t.Fatalf("at max attempts: %v %+v", err, got.Tasks["t1"])
	}
	for name, c := range map[string]struct {
		code  string
		actor eventlog.Actor
	}{
		"gate failure":    {"GATE_FAILED", human},
		"no code":         {"", human},
		"agent":           {OutputRejected, eventlog.Actor{Kind: "agent", ID: "r1"}},
		"system":          {OutputRejected, eventlog.Actor{Kind: "system", ID: "efk"}},
		"import-v2 actor": {OutputRejected, eventlog.Actor{Kind: "system", ID: ImportActorID}},
	} {
		if _, err := rejected(1, 2, c.code, c.actor); err == nil || !strings.Contains(err.Error(), "illegal from verified_pass") {
			t.Errorf("%s: %v", name, err)
		}
	}
	// From submitted, verified_fail is unchanged: any code, any actor.
	b := boardWithTask(StatusSubmitted, 1)
	e := ev(10, "verified_fail", eventlog.RunData{TaskRef: task("t1"), ErrorCode: "GATE_FAILED"})
	e.Actor = eventlog.Actor{Kind: "system", ID: "efk"}
	if got, err := Reduce(b, e); err != nil || got.Tasks["t1"].Status != StatusVerifiedFail {
		t.Fatalf("%v", err)
	}
}

// An output approval is three existing effect events: the proposal records the output and needs a
// human yes (the reducer refuses a self-approval), and executing it releases the task.
func TestOutputApprovalEffect(t *testing.T) {
	b := boardWithTask(StatusVerifiedPass, 1)
	prop := ev(10, "effect_proposed", eventlog.EffectData{TaskRef: task("t1"), EffectID: "output-t1-a1", Kind: "output.approve",
		NeedsYes: true, RequiresHuman: true, Output: "outputs/w/20261125T150405Z-t1"})
	b, err := Reduce(b, prop)
	if err != nil {
		t.Fatal(err)
	}
	if ef := b.Effects["output-t1-a1"]; ef.Output != "outputs/w/20261125T150405Z-t1" || !ef.RequiresHuman || !ef.NeedsYes || ef.TaskID != "t1" {
		t.Fatalf("%+v", ef)
	}
	self := ev(11, "effect_approved", eventlog.EffectData{EffectID: "output-t1-a1", Approval: eventlog.Approval{ApprovedVia: "self", Justification: "looks fine to me"}})
	self.Actor = eventlog.Actor{Kind: "agent", ID: "r1"}
	if _, err := Reduce(b, self); err == nil {
		t.Fatal("an agent self-approved an output")
	}
	if _, err := Reduce(b, ev(11, "effect_executed", eventlog.EffectData{EffectID: "output-t1-a1"})); err == nil {
		t.Fatal("executed without a yes")
	}
	b, err = Reduce(b, ev(11, "effect_approved", eventlog.EffectData{EffectID: "output-t1-a1", Approval: eventlog.Approval{ApprovedVia: "tty", Confirm: "abcd1234"}}))
	if err != nil {
		t.Fatal(err)
	}
	b, err = Reduce(b, ev(12, "effect_executed", eventlog.EffectData{TaskRef: task("t1"), EffectID: "output-t1-a1", Output: "outputs/w/20261125T150405Z-t1"}))
	if err != nil || b.Tasks["t1"].Status != StatusReleased || b.Effects["output-t1-a1"].Status != EffectExecuted {
		t.Fatalf("%v %+v", err, b.Tasks["t1"])
	}
}

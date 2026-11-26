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
	prop := ev(10, "effect_proposed", eventlog.EffectData{TaskRef: task("t1"), EffectID: "output-t1-a1", Kind: OutputKind,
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

// Whatever its events say, an output approval is a human's: the reducer refuses a proposal that
// does not need a human yes, comes from anyone else or names a task with no verified output, and
// an approval or execution by anyone else, a self-approval or an attempting marker. A denial is
// anyone's.
func TestOutputApprovalIsHumanOnly(t *testing.T) {
	agent := eventlog.Actor{Kind: "agent", ID: "r1"}
	system := eventlog.Actor{Kind: "system", ID: "efk"}
	propose := func(status string, d eventlog.EffectData, actor eventlog.Actor) error {
		b := boardWithTask(status, 1)
		d.EffectID, d.Kind = "output-t1-a1", OutputKind
		if d.TaskID == "" {
			d.TaskRef = task("t1")
		}
		e := ev(10, "effect_proposed", d)
		e.Actor = actor
		_, err := Reduce(b, e)
		return err
	}
	human := eventlog.Actor{Kind: "human", ID: "u"}
	good := eventlog.EffectData{NeedsYes: true, RequiresHuman: true}
	if err := propose(StatusVerifiedPass, good, human); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		status string
		d      eventlog.EffectData
		actor  eventlog.Actor
	}{
		"no needs_yes":      {StatusVerifiedPass, eventlog.EffectData{RequiresHuman: true}, human},
		"no requires_human": {StatusVerifiedPass, eventlog.EffectData{NeedsYes: true}, human},
		"agent proposes":    {StatusVerifiedPass, good, agent},
		"system proposes":   {StatusVerifiedPass, good, system},
		"task not verified": {StatusSubmitted, good, human},
		"task released":     {StatusReleased, good, human},
		"unknown task":      {StatusVerifiedPass, eventlog.EffectData{TaskRef: task("nope"), NeedsYes: true, RequiresHuman: true}, human},
	} {
		if err := propose(c.status, c.d, c.actor); err == nil || !strings.Contains(err.Error(), "output") {
			t.Errorf("%s: %v", name, err)
		}
	}
	at := func(status string) Board {
		b := boardWithTask(StatusVerifiedPass, 1)
		b.Effects["output-t1-a1"] = &Effect{EffectID: "output-t1-a1", Kind: OutputKind, TaskID: "t1", Status: status, NeedsYes: true, RequiresHuman: true}
		return b
	}
	for name, c := range map[string]struct {
		status, typ string
		d           eventlog.EffectData
		actor       eventlog.Actor
	}{
		"agent approves":    {EffectProposed, "effect_approved", eventlog.EffectData{Approval: eventlog.Approval{ApprovedVia: "tty", Confirm: "abcd1234"}}, agent},
		"system approves":   {EffectProposed, "effect_approved", eventlog.EffectData{Approval: eventlog.Approval{ApprovedVia: "tty", Confirm: "abcd1234"}}, system},
		"human self":        {EffectProposed, "effect_approved", eventlog.EffectData{Approval: eventlog.Approval{ApprovedVia: "self", Justification: "fine"}}, human},
		"attempting marker": {EffectApproved, "effect_approved", eventlog.EffectData{Attempting: true}, human},
		"agent executes":    {EffectApproved, "effect_executed", eventlog.EffectData{}, agent},
		"system executes":   {EffectApproved, "effect_executed", eventlog.EffectData{}, system},
		"agent fails it":    {EffectApproved, "effect_failed", eventlog.EffectData{}, agent},
	} {
		c.d.EffectID, c.d.TaskRef = "output-t1-a1", task("t1")
		e := ev(10, c.typ, c.d)
		e.Actor = c.actor
		if _, err := Reduce(at(c.status), e); err == nil || !strings.Contains(err.Error(), "only a human") {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, actor := range []eventlog.Actor{human, agent, system} {
		e := ev(10, "effect_denied", eventlog.EffectData{EffectID: "output-t1-a1"})
		e.Actor = actor
		if b, err := Reduce(at(EffectApproved), e); err != nil || b.Effects["output-t1-a1"].Status != EffectDenied {
			t.Errorf("deny by %s: %v", actor.Kind, err)
		}
	}
	// Executing t1's output approval never releases another task.
	b := at(EffectApproved)
	b.Tasks["t2"] = &Task{TaskID: "t2", PlanID: "p1", Status: StatusVerifiedPass, Attempt: 1}
	if _, err := Reduce(b, ev(10, "effect_executed", eventlog.EffectData{TaskRef: task("t2"), EffectID: "output-t1-a1"})); err == nil || !strings.Contains(err.Error(), `not of task "t2"`) {
		t.Errorf("other task: %v", err)
	}
}

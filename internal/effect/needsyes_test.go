package effect

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// queueTask records task id at tier (the plan tier the policy reads from the board).
func (r *rig) queueTask(t *testing.T, id, tier string) {
	t.Helper()
	if err := r.s.Mutate(context.Background(), human, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, Tier: tier}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func (r *rig) proposeFor(t *testing.T, id, taskID string, pol *policy.Engine) policy.Verdict {
	t.Helper()
	v, err := Propose(context.Background(), r.s, r.reg, pol, plainFacts, human,
		policy.Proposal{EffectID: id, Kind: "fake.do", Params: []byte(`{"pr":7}`), Task: board.Task{TaskID: taskID}})
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func (r *rig) board(t *testing.T) board.Board {
	t.Helper()
	b, err := r.s.Board(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func floorEngine(tier string) *policy.Engine {
	e := &policy.Engine{}
	e.SetFloors(map[string]policy.KindFloor{"fake.do": {Tier: tier}})
	return e
}

// D2: an effect needs a yes while it is proposed and its recorded requirement or the current
// policy asks for one; every other status is false, and unknown state fails closed.
func TestNeedsYesNow(t *testing.T) {
	r := newRig(t, Reversible)
	r.queueTask(t, "th", "HUMAN")
	r.queueTask(t, "ta", "AUTO")
	none := &policy.Engine{}
	r.proposeFor(t, "recorded", "th", none)
	r.proposeFor(t, "plain", "ta", none)
	b := r.board(t)
	blobs := r.reg.Blobs
	if !NeedsYesNow(*b.Effects["recorded"], r.reg, blobs, b, none) {
		t.Fatal("proposed with a recorded yes")
	}
	plain := *b.Effects["plain"]
	if plain.NeedsYes || NeedsYesNow(plain, r.reg, blobs, b, none) {
		t.Fatalf("proposed with no requirement: %+v", plain)
	}
	if !NeedsYesNow(plain, r.reg, blobs, b, floorEngine("REVIEWED")) {
		t.Fatal("proposed under a floor applied later")
	}
	if NeedsYesNow(plain, r.reg, blobs, b, floorEngine("AUTO")) {
		t.Fatal("an AUTO floor adds nothing")
	}
	for _, st := range []string{board.EffectApproved, board.EffectExecuted, board.EffectDenied, board.EffectFailed} {
		ef := *b.Effects["recorded"]
		ef.Status = st
		if NeedsYesNow(ef, r.reg, blobs, b, floorEngine("HUMAN")) {
			t.Errorf("%s with a recorded yes is not waiting", st)
		}
	}
	unknown := plain
	unknown.Kind = "nope.kind"
	if !NeedsYesNow(unknown, r.reg, blobs, b, none) {
		t.Fatal("unknown kind must fail closed")
	}
	if !NeedsYesNow(plain, nil, blobs, b, none) {
		t.Fatal("no registry must fail closed")
	}
	if NeedsYesNow(plain, r.reg, blobs, b, nil) {
		t.Fatal("a nil engine applies the plan rule only")
	}
	// Params are read from the blobs the caller names, never from reg.Blobs (bound only in release).
	unbound := NewRegistry()
	_ = unbound.Register(Kind{Name: "fake.do", Reversibility: Reversible, Schema: schemaPR, Execute: r.reg.kinds["fake.do"].Execute})
	if NeedsYesNow(plain, unbound, blobs, b, none) {
		t.Fatal("registry without Blobs: params come from the blobs argument")
	}
	if err := os.Remove(filepath.Join(blobs.Dir, plain.ParamsSHA256)); err != nil {
		t.Fatal(err)
	}
	if !NeedsYesNow(plain, r.reg, blobs, b, none) {
		t.Fatal("missing params blob must fail closed")
	}
}

// D10: a floor's yes is recorded as requires_human at proposal.
func TestProposeRecordsRequiresHuman(t *testing.T) {
	r := newRig(t, Reversible)
	r.queueTask(t, "ta", "AUTO")
	if v := r.proposeFor(t, "floor", "ta", floorEngine("REVIEWED")); !v.NeedsYes || !v.HumanOnly {
		t.Fatalf("%+v", v)
	}
	r.queueTask(t, "th", "HUMAN")
	if v := r.proposeFor(t, "plan", "th", floorEngine("AUTO")); !v.NeedsYes || v.HumanOnly {
		t.Fatalf("%+v", v)
	}
	b := r.board(t)
	if ef := b.Effects["floor"]; !ef.NeedsYes || !ef.RequiresHuman {
		t.Fatalf("%+v", ef)
	}
	if ef := b.Effects["plan"]; !ef.NeedsYes || ef.RequiresHuman {
		t.Fatalf("%+v", ef)
	}
}

// D10: a self-approval never satisfies a floor that is human-only now. Execute denies the effect
// with the human-approval reason and reports APPROVAL_REQUIRED; a human yes still executes.
func TestExecuteDeniesSelfApprovalUnderHumanFloor(t *testing.T) {
	r := newRig(t, Reversible)
	r.queueTask(t, "th", "HUMAN")
	none := &policy.Engine{}
	r.proposeFor(t, "self", "th", none)
	r.proposeFor(t, "human", "th", none)
	agent := store.Meta{Actor: eventlog.Actor{Kind: "agent", ID: "r1"}}
	if err := r.s.Mutate(context.Background(), agent, func(tx *store.Tx) error {
		_, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: "self", Approval: eventlog.Approval{ApprovedVia: "self",
			Actor: "agent:r1:m", Justification: "why", JustificationSHA256: "h"}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := r.s.Mutate(context.Background(), human, func(tx *store.Tx) error {
		_, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: "human", Approval: eventlog.Approval{ApprovedVia: "chat"}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	r.pol = floorEngine("HUMAN")
	if err := r.exec("self"); code(err) != "APPROVAL_REQUIRED" {
		t.Fatalf("%v", err)
	}
	if ef := r.effect(t, "self"); ef.Status != board.EffectDenied || !slices.Contains(ef.Reasons, HumanApprovalReason("fake.do")) {
		t.Fatalf("%+v", ef)
	}
	if r.calls.Load() != 0 {
		t.Fatal("executor ran")
	}
	if err := r.exec("human"); err != nil {
		t.Fatal(err)
	}
	if ef := r.effect(t, "human"); ef.Status != board.EffectExecuted {
		t.Fatalf("%+v", ef)
	}
	// Without a floor the plan-tier self-approval executes as before.
	r.proposeFor(t, "self2", "th", none)
	if err := r.s.Mutate(context.Background(), agent, func(tx *store.Tx) error {
		_, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: "self2", Approval: eventlog.Approval{ApprovedVia: "self",
			Actor: "agent:r1:m", Justification: "why2", JustificationSHA256: "h2"}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	r.pol = none
	if err := r.exec("self2"); err != nil {
		t.Fatal(err)
	}
}

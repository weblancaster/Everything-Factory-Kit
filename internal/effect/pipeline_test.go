package effect

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

var human = store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "u"}}

type rig struct {
	dir   string
	s     *store.FSStore
	reg   *Registry
	pol   *policy.Engine
	calls atomic.Int32
}

func newRig(t *testing.T, rev Reversibility) *rig {
	t.Helper()
	dir := t.TempDir()
	r := &rig{dir: dir, s: store.Open(dir, store.Options{}), reg: NewRegistry(), pol: &policy.Engine{}}
	r.reg.Blobs = eventlog.Blobs{Dir: filepath.Join(dir, "blobs", "sha256")}
	k := Kind{Name: "fake.do", Reversibility: rev, Schema: schemaPR,
		Execute: func(_ context.Context, _ string, p json.RawMessage, _ ExecEnv) (json.RawMessage, error) {
			r.calls.Add(1)
			return json.RawMessage(`{"ok":true,"params":` + string(p) + `}`), nil
		},
		Reconcile: func(context.Context, string, ExecEnv) (bool, json.RawMessage, error) {
			return true, json.RawMessage(`{"reconciled":true}`), nil
		}}
	if err := r.reg.Register(k); err != nil {
		t.Fatal(err)
	}
	return r
}

func plainFacts(_ context.Context, b board.Board) (policy.Facts, error) {
	return policy.Facts{Board: b}, nil
}

func (r *rig) propose(t *testing.T, id, tier string) policy.Verdict {
	t.Helper()
	v, err := Propose(context.Background(), r.s, r.reg, r.pol, plainFacts, human,
		policy.Proposal{EffectID: id, Kind: "fake.do", Params: json.RawMessage(`{"pr":7}`), Tier: tier})
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func (r *rig) exec(id string) error {
	return Execute(context.Background(), r.s, r.reg, r.pol, plainFacts, human, id)
}

func (r *rig) effect(t *testing.T, id string) board.Effect {
	t.Helper()
	b, err := r.s.Board(context.Background())
	if err != nil || b.Effects[id] == nil {
		t.Fatalf("%v %v", err, b.Effects)
	}
	return *b.Effects[id]
}

type denyAll struct{}

func (denyAll) ID() string                                            { return "deny_all" }
func (denyAll) Applies(string) bool                                   { return true }
func (denyAll) Evaluate(policy.Proposal, policy.Facts) (bool, string) { return false, "nope" }

func TestProposeRejectsInvalidParams(t *testing.T) {
	r := newRig(t, Reversible)
	_, err := Propose(context.Background(), r.s, r.reg, r.pol, plainFacts, human,
		policy.Proposal{EffectID: "e1", Kind: "fake.do", Params: json.RawMessage(`{}`), Tier: "AUTO"})
	if code(err) != "EFFECT_INVALID" {
		t.Fatalf("%v", err)
	}
	if b, _ := r.s.Board(context.Background()); len(b.Effects) != 0 {
		t.Fatal("invalid effect recorded")
	}
}

func TestDeniedNeverExecutes(t *testing.T) {
	r := newRig(t, Reversible)
	r.pol.Add(denyAll{})
	if v := r.propose(t, "e1", "AUTO"); v.Allow {
		t.Fatal("allowed")
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectDenied || ef.Reasons[0] != "nope" {
		t.Fatalf("%+v", ef)
	}
	if code(r.exec("e1")) != "POLICY_DENIED" || r.calls.Load() != 0 {
		t.Fatalf("executor called %d", r.calls.Load())
	}
}

func TestExecuteTwiceCallsExecutorOnce(t *testing.T) {
	r := newRig(t, Reversible)
	if v := r.propose(t, "e1", "AUTO"); !v.Allow || v.NeedsYes {
		t.Fatalf("%+v", v)
	}
	for i := 0; i < 2; i++ {
		if err := r.exec("e1"); err != nil {
			t.Fatal(err)
		}
	}
	if r.calls.Load() != 1 || r.effect(t, "e1").Status != board.EffectExecuted {
		t.Fatalf("calls %d %+v", r.calls.Load(), r.effect(t, "e1"))
	}
}

func TestNeedsYesRequiresApproval(t *testing.T) {
	r := newRig(t, Irreversible)
	if v := r.propose(t, "e1", "REVIEW"); !v.NeedsYes {
		t.Fatalf("%+v", v)
	}
	if code(r.exec("e1")) != "APPROVAL_REQUIRED" || r.calls.Load() != 0 {
		t.Fatal("ran without approval")
	}
}

func approve(t *testing.T, s store.Store, id string) {
	t.Helper()
	if err := s.Mutate(context.Background(), human, func(tx *store.Tx) error {
		_, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: id})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestPolicyFlipBetweenApproveAndExecute(t *testing.T) {
	r := newRig(t, Irreversible)
	r.propose(t, "e1", "HUMAN")
	approve(t, r.s, "e1")
	r.pol.Add(denyAll{})
	if code(r.exec("e1")) != "POLICY_DENIED" || r.calls.Load() != 0 {
		t.Fatalf("calls %d", r.calls.Load())
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectDenied {
		t.Fatalf("%+v", ef)
	}
}

func TestKillswitchBetweenApproveAndExecute(t *testing.T) {
	r := newRig(t, Financial)
	r.propose(t, "e1", "AUTO")
	approve(t, r.s, "e1")
	_ = r.s.Mutate(context.Background(), human, func(tx *store.Tx) error {
		_, err := tx.Emit("killswitch_engaged", eventlog.KillswitchData{Reason: "test"})
		return err
	})
	if code(r.exec("e1")) != "POLICY_DENIED" || r.calls.Load() != 0 {
		t.Fatal("executed under killswitch")
	}
}

// crashAfter fails every Mutate after the first n, simulating a process dying.
type crashAfter struct {
	store.Store
	n int
}

func (c *crashAfter) Mutate(ctx context.Context, m store.Meta, fn func(*store.Tx) error) error {
	if c.n == 0 {
		return errors.New("simulated crash")
	}
	c.n--
	return c.Store.Mutate(ctx, m, fn)
}

func TestRecoverAfterCrashUsesReconcile(t *testing.T) {
	r := newRig(t, Financial)
	r.propose(t, "e1", "AUTO")
	approve(t, r.s, "e1")
	crashing := &crashAfter{Store: r.s, n: 1} // in-flight mark lands, outcome record doesn't
	if err := Execute(context.Background(), crashing, r.reg, r.pol, plainFacts, human, "e1"); err == nil {
		t.Fatal("want crash")
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectApproved || !ef.Attempting || r.calls.Load() != 1 {
		t.Fatalf("%+v calls %d", ef, r.calls.Load())
	}
	if err := Recover(context.Background(), r.s, r.reg, human); err != nil {
		t.Fatal(err)
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectExecuted || ef.Attempting {
		t.Fatalf("%+v", ef)
	}
	if err := r.exec("e1"); err != nil || r.calls.Load() != 1 {
		t.Fatalf("%v calls %d", err, r.calls.Load())
	}
}

func TestParamsStoredAsBlob(t *testing.T) {
	r := newRig(t, Reversible)
	r.propose(t, "e1", "AUTO")
	body, err := r.reg.Blobs.Get(r.effect(t, "e1").ParamsSHA256)
	if err != nil || string(body) != `{"pr":7}` {
		t.Fatalf("%v %s", err, body)
	}
}

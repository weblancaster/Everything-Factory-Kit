package effect

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

var agent = store.Meta{Actor: eventlog.Actor{Kind: "agent", ID: "run-1"}}

// Review #295-1: caller-supplied Tier/Task/Autonomous are ignored; the board decides.
func TestProposeIgnoresCallerTier(t *testing.T) {
	r := newRig(t, Irreversible)
	v, err := Propose(context.Background(), r.s, r.reg, r.pol, plainFacts, agent,
		policy.Proposal{EffectID: "e1", Kind: "fake.do", Params: json.RawMessage(`{"pr":7}`), Tier: "AUTO", Autonomous: true})
	if err != nil {
		t.Fatal(err)
	}
	if !v.NeedsYes || !r.effect(t, "e1").NeedsYes {
		t.Fatalf("caller tier trusted: %+v", v)
	}
	if code(Execute(context.Background(), r.s, r.reg, r.pol, plainFacts, agent, "e1")) != "APPROVAL_REQUIRED" || r.calls.Load() != 0 {
		t.Fatalf("executed without approval: calls %d", r.calls.Load())
	}
}

func TestProposeRefusesUnknownTaskForIrreversible(t *testing.T) {
	r := newRig(t, Irreversible)
	_, err := Propose(context.Background(), r.s, r.reg, r.pol, plainFacts, agent,
		policy.Proposal{EffectID: "e1", Kind: "fake.do", Params: json.RawMessage(`{"pr":7}`), Task: board.Task{TaskID: "ghost"}})
	if code(err) != "EFFECT_INVALID" {
		t.Fatalf("%v", err)
	}
}

func TestProposeUsesBoardTaskTier(t *testing.T) {
	r := newRig(t, Irreversible)
	_ = r.s.Mutate(context.Background(), human, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", PlanID: "p", Tier: "AUTO"}})
		return err
	})
	v, err := Propose(context.Background(), r.s, r.reg, r.pol, plainFacts, agent,
		policy.Proposal{EffectID: "e1", Kind: "fake.do", Params: json.RawMessage(`{"pr":7}`), Task: board.Task{TaskID: "t1"}, Tier: "HUMAN"})
	if err != nil || v.NeedsYes {
		t.Fatalf("%v %+v", err, v)
	}
}

// Review #295-1: Execute recomputes NeedsYes from the board and refuses a still-proposed effect.
func TestExecuteRecomputesNeedsYes(t *testing.T) {
	r := newRig(t, Irreversible)
	_ = r.s.Mutate(context.Background(), human, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", PlanID: "p", Tier: "AUTO"}})
		return err
	})
	// A forged/stale proposal recorded with needs_yes=false while the task is now HUMAN tier.
	_ = r.s.Mutate(context.Background(), human, func(tx *store.Tx) error {
		sha, _ := r.reg.Blobs.Put([]byte(`{"pr":7}`))
		if _, err := tx.Emit("effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: "t1"}, EffectID: "e1", Kind: "fake.do", ParamsSHA256: sha}); err != nil {
			return err
		}
		_, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", Tier: "HUMAN"}})
		return err
	})
	if code(r.exec("e1")) != "APPROVAL_REQUIRED" || r.calls.Load() != 0 {
		t.Fatalf("calls %d", r.calls.Load())
	}
}

// Review #295-2: a retry with the same op-id must not crash or re-run the executor.
func TestExecuteRetrySameOpID(t *testing.T) {
	r := newRig(t, Reversible)
	r.propose(t, "e1", "AUTO")
	m := human
	m.OpID = "op-exec"
	for i := 0; i < 2; i++ {
		if err := Execute(context.Background(), r.s, r.reg, r.pol, plainFacts, m, "e1"); err != nil {
			t.Fatalf("try %d: %v", i, err)
		}
	}
	if r.calls.Load() != 1 {
		t.Fatalf("calls %d", r.calls.Load())
	}
}

func TestExecuteRetrySameOpIDWhileInFlight(t *testing.T) {
	r := newRig(t, Reversible)
	r.propose(t, "e1", "AUTO")
	m := human
	m.OpID = "op-exec"
	crashing := &crashAfter{Store: r.s, n: 1}
	_ = Execute(context.Background(), crashing, r.reg, r.pol, plainFacts, m, "e1")
	if err := Execute(context.Background(), r.s, r.reg, r.pol, plainFacts, m, "e1"); code(err) != "EFFECT_IN_FLIGHT" {
		t.Fatalf("got %v", err)
	}
}

// Review #295-3: Recover must not fail an effect whose executor is still running.
func TestRecoverSkipsLiveExecutor(t *testing.T) {
	r := newRig(t, Irreversible)
	started, release := make(chan struct{}), make(chan struct{})
	k, _ := r.reg.Get("fake.do")
	k.Reconcile = nil
	k.Execute = func(context.Context, string, json.RawMessage, ExecEnv) (json.RawMessage, error) {
		close(started)
		<-release
		return json.RawMessage(`{}`), nil
	}
	r.reg.kinds["fake.do"] = k
	r.propose(t, "e1", "HUMAN")
	approve(t, r.s, "e1")
	done := make(chan error)
	go func() { done <- r.exec("e1") }()
	<-started
	if err := Recover(context.Background(), store.Open(r.dir, store.Options{}), r.reg, human); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("executor outcome rejected: %v", err)
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectExecuted {
		t.Fatalf("%+v", ef)
	}
}

// Review #295-4: a reconciler can report "never executed"; the effect becomes failed.
func TestReconcileNotExecuted(t *testing.T) {
	r := newRig(t, Financial)
	k, _ := r.reg.Get("fake.do")
	k.Reconcile = func(context.Context, string, ExecEnv) (bool, json.RawMessage, error) {
		return false, nil, ErrNotExecuted
	}
	r.reg.kinds["fake.do"] = k
	r.propose(t, "e1", "AUTO")
	approve(t, r.s, "e1")
	_ = Execute(context.Background(), &crashAfter{Store: r.s, n: 1}, r.reg, r.pol, plainFacts, human, "e1")
	if err := Recover(context.Background(), r.s, r.reg, human); err != nil {
		t.Fatal(err)
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectFailed {
		t.Fatalf("%+v", ef)
	}
}

// Review #295-5: executor error text never reaches the hash-chained log.
func TestExecutorErrorTextNotLogged(t *testing.T) {
	r := newRig(t, Reversible)
	k, _ := r.reg.Get("fake.do")
	k.Execute = func(context.Context, string, json.RawMessage, ExecEnv) (json.RawMessage, error) {
		return nil, errors.New("GET https://api.example/x?token=SEKRET123 failed")
	}
	r.reg.kinds["fake.do"] = k
	r.propose(t, "e1", "AUTO")
	err := r.exec("e1")
	if code(err) != "EFFECT_FAILED" || !strings.Contains(err.Error(), "SEKRET123") {
		t.Fatalf("caller should still see the full error: %v", err)
	}
	raw, _ := os.ReadFile(filepath.Join(r.dir, "events.jsonl"))
	if strings.Contains(string(raw), "SEKRET123") {
		t.Fatalf("secret in log: %s", raw)
	}
}

// Review #295-7: two processes executing the same effect run the executor once.
func TestConcurrentExecuteRunsOnce(t *testing.T) {
	r := newRig(t, Reversible)
	k, _ := r.reg.Get("fake.do")
	inner := k.Execute
	k.Execute = func(ctx context.Context, id string, p json.RawMessage, env ExecEnv) (json.RawMessage, error) {
		time.Sleep(20 * time.Millisecond)
		return inner(ctx, id, p, env)
	}
	r.reg.kinds["fake.do"] = k
	r.propose(t, "e1", "AUTO")
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = Execute(context.Background(), store.Open(r.dir, store.Options{}), r.reg, r.pol, plainFacts, human, "e1")
		}()
	}
	wg.Wait()
	if r.calls.Load() != 1 {
		t.Fatalf("calls %d", r.calls.Load())
	}
}

// Review #295-7: a FactsFn error fails closed — nothing is emitted, nothing runs.
func TestFactsErrorFailsClosed(t *testing.T) {
	r := newRig(t, Reversible)
	r.propose(t, "e1", "AUTO")
	bad := func(context.Context, board.Board) (policy.Facts, error) {
		return policy.Facts{}, errors.New("facts down")
	}
	if err := Execute(context.Background(), r.s, r.reg, r.pol, bad, human, "e1"); err == nil || r.calls.Load() != 0 {
		t.Fatalf("%v calls %d", err, r.calls.Load())
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectProposed || ef.Attempting {
		t.Fatalf("%+v", ef)
	}
}

// Review #295-6: the reducer refuses a human-approval event from a non-human actor.
func TestReducerRejectsAgentApproval(t *testing.T) {
	r := newRig(t, Irreversible)
	r.propose(t, "e1", "HUMAN")
	err := r.s.Mutate(context.Background(), agent, func(tx *store.Tx) error {
		_, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: "e1"})
		return err
	})
	if err == nil || r.effect(t, "e1").Status != board.EffectProposed {
		t.Fatalf("agent approval accepted: %v", err)
	}
}

// Review #295-3: Recover skips an effect whose per-effect lock is held by a live process.
func TestRecoverSkipsLockedEffect(t *testing.T) {
	r := newRig(t, Irreversible)
	k, _ := r.reg.Get("fake.do")
	k.Reconcile = nil
	r.reg.kinds["fake.do"] = k
	r.propose(t, "e1", "HUMAN")
	approve(t, r.s, "e1")
	_ = Execute(context.Background(), &crashAfter{Store: r.s, n: 1}, r.reg, r.pol, plainFacts, human, "e1")
	l, err := lock.Acquire(context.Background(), effectLockPath(r.reg, "e1"))
	if err != nil {
		t.Fatal(err)
	}
	if err := Recover(context.Background(), r.s, r.reg, human); err != nil {
		t.Fatal(err)
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectApproved || !ef.Attempting {
		t.Fatalf("live effect recovered: %+v", ef)
	}
	_ = l.Release()
	if err := Recover(context.Background(), r.s, r.reg, human); err != nil {
		t.Fatal(err)
	}
	if ef := r.effect(t, "e1"); ef.Status != board.EffectFailed {
		t.Fatalf("%+v", ef)
	}
}

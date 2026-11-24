package effect

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

type FactsFn func(ctx context.Context, b board.Board) (policy.Facts, error)

// step derives a per-step op id so one caller op id still dedupes each step on retry.
func step(m store.Meta, name string) store.Meta {
	if m.OpID != "" {
		m.OpID += ":" + name
	}
	return m
}

// Propose: validate → policy → emit effect_proposed (+ effect_denied if denied). Params body → blobs.
// Only p.EffectID, p.Kind, p.Params and p.Task.TaskID are taken from the caller. Tier, the task
// record and Autonomous are derived from the board under the lock, so an agent can't mark its
// own effect as "no approval needed". A non-reversible effect naming an unknown task is refused.
func Propose(ctx context.Context, s store.Store, reg *Registry, pol *policy.Engine, facts FactsFn, m store.Meta, p policy.Proposal) (policy.Verdict, error) {
	if p.EffectID == "" {
		return policy.Verdict{}, efkerr.New("EFFECT_INVALID", "missing effect id")
	}
	if err := reg.Validate(p.Kind, p.Params); err != nil {
		return policy.Verdict{}, err
	}
	k, _ := reg.Get(p.Kind)
	sha, err := reg.Blobs.Put(p.Params)
	if err != nil {
		return policy.Verdict{}, err
	}
	taskID := p.Task.TaskID
	var v policy.Verdict
	err = s.Mutate(ctx, step(m, "propose"), func(tx *store.Tx) error {
		if taskID != "" && tx.Board.Tasks[taskID] == nil && k.Reversibility != Reversible {
			return efkerr.New("EFFECT_INVALID", p.EffectID+": unknown task "+taskID)
		}
		bp := ProposalFor(board.Effect{EffectID: p.EffectID, Kind: p.Kind, TaskID: taskID, Base: p.Base}, k, tx.Board, p.Params)
		f, err := facts(ctx, tx.Board)
		if err != nil {
			return err
		}
		v = pol.Evaluate(bp, f)
		if _, err := tx.Emit("effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: taskID},
			EffectID: p.EffectID, Kind: p.Kind, ParamsSHA256: sha, NeedsYes: v.NeedsYes, Base: p.Base,
			RequiresHuman: v.HumanOnly}); err != nil {
			return err
		}
		if !v.Allow {
			_, err = tx.Emit("effect_denied", eventlog.EffectData{EffectID: p.EffectID, Reasons: v.Reasons})
		}
		return err
	})
	return v, err
}

// ProposalFor is the policy proposal of an effect, built from the board (the task record, its
// tier and its plan's autonomy), never from what the proposer claimed.
func ProposalFor(ef board.Effect, k Kind, b board.Board, params json.RawMessage) policy.Proposal {
	p := policy.Proposal{EffectID: ef.EffectID, Kind: ef.Kind, Rev: k.Reversibility, Params: params, Base: ef.Base}
	if t := b.Tasks[ef.TaskID]; t != nil {
		p.Task, p.Tier = *t, t.Tier
		if pl := b.Plans[t.PlanID]; pl != nil {
			p.Autonomous = pl.Autonomous
		}
	}
	return p
}

// HumanApprovalReason is the effect_denied reason Execute records for a self-approved effect
// whose kind's floor now demands a human yes. Release proposes a fresh effect after it.
func HumanApprovalReason(kind string) string {
	return "human approval required (effects." + kind + ".tier)"
}

// NeedsYesNow reports whether ef is waiting for a yes: it is proposed and its recorded
// requirement (needs_yes at proposal) or the current policy asks for one. A recorded requirement
// clears only through an approval, which moves the effect out of proposed, so every other status
// is false. A proposed effect of an unknown kind, or whose params blob cannot be read from blobs,
// needs a yes (fail closed). pending, approve, overview and the daemon all decide with this.
func NeedsYesNow(ef board.Effect, reg *Registry, blobs eventlog.Blobs, b board.Board, pol *policy.Engine) bool {
	if ef.Status != board.EffectProposed {
		return false
	}
	if ef.NeedsYes || ef.RequiresHuman || reg == nil {
		return true
	}
	k, ok := reg.Get(ef.Kind)
	if !ok {
		return true
	}
	params, err := blobs.Get(ef.ParamsSHA256)
	if err != nil {
		return true
	}
	return pol.Requirement(ProposalFor(ef, k, b, params)).Yes
}

var errDone = errors.New("already terminal")

// effectLockPath is the per-effect OS lock held for the whole execution (attempt → executor →
// outcome). Recover skips an in-flight effect whose lock is held: its executor is still alive.
func effectLockPath(reg *Registry, effectID string) string {
	dir := reg.LockDir
	if dir == "" {
		dir = filepath.Join(reg.Blobs.Dir, "..", "..", "locks")
	}
	sum := sha256.Sum256([]byte(effectID))
	return filepath.Join(dir, "effect-"+hex.EncodeToString(sum[:8])+".lock")
}

func tryEffectLock(reg *Registry, effectID string) (*lock.Lock, error) {
	if reg.LockDir == "" && reg.Blobs.Dir == "" {
		return nil, efkerr.New("EFFECT_INVALID", "registry has no LockDir")
	}
	p := effectLockPath(reg, effectID)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // one non-blocking attempt
	return lock.Acquire(ctx, p)
}

// Execute: effect must be approved, or proposed with NeedsYes=false (recomputed from the board
// now, not trusted from propose time). Re-checks policy with fresh facts, runs the executor
// OUTSIDE the board lock (holding a per-effect lock), then records effect_executed /
// effect_failed. Idempotent on effectID and safe to retry with the same op id. A self-approved
// effect whose kind's floor now demands a human yes is denied (HumanApprovalReason) and reported
// as APPROVAL_REQUIRED.
func Execute(ctx context.Context, s store.Store, reg *Registry, pol *policy.Engine, facts FactsFn, m store.Meta, effectID string) error {
	el, err := tryEffectLock(reg, effectID)
	if errors.Is(err, lock.ErrLocked) {
		return efkerr.New("EFFECT_IN_FLIGHT", effectID+" is already executing")
	}
	if err != nil {
		return err
	}
	defer el.Release()
	var (
		k       Kind
		params  json.RawMessage
		denyErr error
		wrote   bool
	)
	err = s.Mutate(ctx, step(m, "attempt"), func(tx *store.Tx) error {
		ef := tx.Board.Effects[effectID]
		if ef == nil {
			return efkerr.New("EFFECT_UNKNOWN", "no effect "+effectID)
		}
		if err := gate(*ef); err != nil {
			return err
		}
		var ok bool
		if k, ok = reg.Get(ef.Kind); !ok {
			return efkerr.New("EFFECT_UNKNOWN", "unknown effect kind "+ef.Kind)
		}
		body, err := reg.Blobs.Get(ef.ParamsSHA256)
		if err != nil {
			return err
		}
		params = body
		f, err := facts(ctx, tx.Board)
		if err != nil {
			return err
		}
		v := pol.Evaluate(ProposalFor(*ef, k, tx.Board, params), f)
		if !v.Allow {
			denyErr = efkerr.New("POLICY_DENIED", effectID+": "+strings.Join(v.Reasons, "; "))
			_, err = tx.Emit("effect_denied", eventlog.EffectData{EffectID: effectID, Reasons: v.Reasons})
			return err
		}
		if ef.Status == board.EffectApproved && ef.ApprovedVia == "self" && v.HumanOnly {
			// A self-approval never satisfies a floor that only a human yes clears.
			reason := HumanApprovalReason(ef.Kind)
			denyErr = efkerr.New("APPROVAL_REQUIRED", effectID+": "+reason)
			_, err = tx.Emit("effect_denied", eventlog.EffectData{EffectID: effectID, Reasons: []string{reason}})
			return err
		}
		if ef.Status == board.EffectProposed && v.NeedsYes {
			return efkerr.New("APPROVAL_REQUIRED", effectID+" needs approval")
		}
		d := eventlog.EffectData{EffectID: effectID, Attempting: true}
		if ef.Status == board.EffectProposed {
			// No yes was recorded: policy lets it run. The log says so, and why (tier or task_grant).
			d.Approval, d.Basis = eventlog.Approval{ApprovedVia: "policy"}, v.Basis
		}
		_, err = tx.Emit("effect_approved", d)
		wrote = err == nil
		return err
	})
	switch {
	case errors.Is(err, errDone):
		return nil
	case err != nil:
		return err
	case denyErr != nil:
		return denyErr
	case !wrote:
		// Same op id already recorded the attempt: report the effect's current state, never re-run.
		b, err := s.Board(ctx)
		if err != nil {
			return err
		}
		ef := b.Effects[effectID]
		if ef == nil {
			return efkerr.New("EFFECT_UNKNOWN", "no effect "+effectID)
		}
		if err := gate(*ef); err != nil && !errors.Is(err, errDone) {
			return err
		}
		if ef.Status == board.EffectExecuted || ef.Status == board.EffectFailed {
			return nil
		}
		return efkerr.New("EFFECT_IN_FLIGHT", effectID+" attempt already recorded by this op id")
	}
	out, xerr := k.Execute(ctx, effectID, params, reg.Env)
	return record(ctx, s, step(m, "outcome"), effectID, out, xerr)
}

// gate maps an effect's recorded state to Execute's early exits.
func gate(ef board.Effect) error {
	switch {
	case ef.Status == board.EffectExecuted || ef.Status == board.EffectFailed:
		return errDone
	case ef.Status == board.EffectDenied:
		return efkerr.New("POLICY_DENIED", ef.EffectID+": "+strings.Join(ef.Reasons, "; "))
	case ef.Attempting:
		return efkerr.New("EFFECT_IN_FLIGHT", ef.EffectID+" is already executing")
	case ef.Status == board.EffectProposed && ef.NeedsYes:
		return efkerr.New("APPROVAL_REQUIRED", ef.EffectID+" needs approval")
	}
	return nil
}

func record(ctx context.Context, s store.Store, m store.Meta, effectID string, out json.RawMessage, xerr error) error {
	d := eventlog.EffectData{EffectID: effectID, Outcome: out}
	typ := "effect_executed"
	if xerr != nil {
		// Only a short class goes into the hash-chained log: executor errors often carry URLs
		// with tokens or headers. The full text is returned to the caller (local stderr).
		typ, d.Reasons = "effect_failed", []string{errorClass(xerr)}
	}
	if err := s.Mutate(ctx, m, func(tx *store.Tx) error {
		_, err := tx.Emit(typ, d)
		return err
	}); err != nil {
		return err
	}
	if xerr != nil {
		return efkerr.New("EFFECT_FAILED", effectID+": "+xerr.Error())
	}
	return nil
}

// Recover: on daemon start, for every effect left "approved" with an execution attempt in flight
// whose per-effect lock is free (no live executor), call Reconcile and record the real outcome.
// A kind without Reconcile is recorded as failed (the outcome is unknown; a human decides).
// A reconciler returning ErrNotExecuted records effect_failed so a human can propose it again.
// Not-yet-done reconciles are left in flight.
func Recover(ctx context.Context, s store.Store, reg *Registry, m store.Meta) error {
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for id, ef := range b.Effects {
		if ef.Status != board.EffectApproved || !ef.Attempting {
			continue
		}
		el, lerr := tryEffectLock(reg, id)
		if errors.Is(lerr, lock.ErrLocked) {
			continue // a live process is executing it
		}
		if lerr != nil {
			errs = append(errs, lerr)
			continue
		}
		if err := recoverOne(ctx, s, reg, m, id, *ef); err != nil {
			errs = append(errs, err)
		}
		_ = el.Release()
	}
	return errors.Join(errs...)
}

func recoverOne(ctx context.Context, s store.Store, reg *Registry, m store.Meta, id string, ef board.Effect) error {
	{
		k, ok := reg.Get(ef.Kind)
		if !ok || k.Reconcile == nil {
			err := record(ctx, s, step(m, "recover:"+id), id, nil, errors.New("interrupted mid-execution; no reconciler, outcome unknown"))
			if err != nil && !isCode(err, "EFFECT_FAILED") {
				return err
			}
			return nil
		}
		env := reg.Env
		if body, err := reg.Blobs.Get(ef.ParamsSHA256); err == nil {
			env.Params = body
		}
		done, out, rerr := k.Reconcile(ctx, id, env)
		if errors.Is(rerr, ErrNotExecuted) {
			err := record(ctx, s, step(m, "recover:"+id), id, nil, ErrNotExecuted)
			if err != nil && !isCode(err, "EFFECT_FAILED") {
				return err
			}
			return nil
		}
		if rerr != nil {
			return rerr
		}
		if done {
			return record(ctx, s, step(m, "recover:"+id), id, out, nil)
		}
	}
	return nil
}

func errorClass(err error) string {
	var e *efkerr.Error
	switch {
	case errors.As(err, &e):
		return "executor_error: " + e.Code
	case errors.Is(err, context.DeadlineExceeded):
		return "executor_error: timeout"
	case errors.Is(err, context.Canceled):
		return "executor_error: cancelled"
	case errors.Is(err, ErrNotExecuted):
		return "not_executed: reconciler found no trace"
	}
	return "executor_error"
}

func isCode(err error, c string) bool {
	var e *efkerr.Error
	return errors.As(err, &e) && e.Code == c
}

// ErrNotExecuted is returned by a Reconciler that has established the effect never happened.
var ErrNotExecuted = errors.New("effect was not executed")

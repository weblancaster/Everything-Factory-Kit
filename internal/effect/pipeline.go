package effect

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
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
func Propose(ctx context.Context, s store.Store, reg *Registry, pol *policy.Engine, facts FactsFn, m store.Meta, p policy.Proposal) (policy.Verdict, error) {
	if p.EffectID == "" {
		return policy.Verdict{}, efkerr.New("EFFECT_INVALID", "missing effect id")
	}
	if err := reg.Validate(p.Kind, p.Params); err != nil {
		return policy.Verdict{}, err
	}
	k, _ := reg.Get(p.Kind)
	p.Rev = k.Reversibility
	sha, err := reg.Blobs.Put(p.Params)
	if err != nil {
		return policy.Verdict{}, err
	}
	var v policy.Verdict
	err = s.Mutate(ctx, step(m, "propose"), func(tx *store.Tx) error {
		f, err := facts(ctx, tx.Board)
		if err != nil {
			return err
		}
		v = pol.Evaluate(p, f)
		if _, err := tx.Emit("effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: p.Task.TaskID},
			EffectID: p.EffectID, Kind: p.Kind, ParamsSHA256: sha, NeedsYes: v.NeedsYes}); err != nil {
			return err
		}
		if !v.Allow {
			_, err = tx.Emit("effect_denied", eventlog.EffectData{EffectID: p.EffectID, Reasons: v.Reasons})
		}
		return err
	})
	return v, err
}

func proposalFor(ef board.Effect, k Kind, b board.Board, params json.RawMessage) policy.Proposal {
	p := policy.Proposal{EffectID: ef.EffectID, Kind: ef.Kind, Rev: k.Reversibility, Params: params}
	if t := b.Tasks[ef.TaskID]; t != nil {
		p.Task, p.Tier = *t, t.Tier
		if pl := b.Plans[t.PlanID]; pl != nil {
			p.Autonomous = pl.Autonomous
		}
	}
	return p
}

var errDone = errors.New("already terminal")

// Execute: effect must be approved, or proposed with NeedsYes=false. Re-checks policy with fresh facts,
// runs the executor OUTSIDE the lock, then records effect_executed / effect_failed. Idempotent on effectID.
func Execute(ctx context.Context, s store.Store, reg *Registry, pol *policy.Engine, facts FactsFn, m store.Meta, effectID string) error {
	var (
		k       Kind
		params  json.RawMessage
		denyErr error
	)
	err := s.Mutate(ctx, step(m, "attempt"), func(tx *store.Tx) error {
		ef := tx.Board.Effects[effectID]
		if ef == nil {
			return efkerr.New("EFFECT_UNKNOWN", "no effect "+effectID)
		}
		switch {
		case ef.Status == board.EffectExecuted || ef.Status == board.EffectFailed:
			return errDone
		case ef.Status == board.EffectDenied:
			return efkerr.New("POLICY_DENIED", effectID+": "+strings.Join(ef.Reasons, "; "))
		case ef.Attempting:
			return efkerr.New("EFFECT_IN_FLIGHT", effectID+" is already executing")
		case ef.Status == board.EffectProposed && ef.NeedsYes:
			return efkerr.New("APPROVAL_REQUIRED", effectID+" needs approval")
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
		if v := pol.Evaluate(proposalFor(*ef, k, tx.Board, params), f); !v.Allow {
			denyErr = efkerr.New("POLICY_DENIED", effectID+": "+strings.Join(v.Reasons, "; "))
			_, err = tx.Emit("effect_denied", eventlog.EffectData{EffectID: effectID, Reasons: v.Reasons})
			return err
		}
		_, err = tx.Emit("effect_approved", eventlog.EffectData{EffectID: effectID, Attempting: true})
		return err
	})
	switch {
	case errors.Is(err, errDone):
		return nil
	case err != nil:
		return err
	case denyErr != nil:
		return denyErr
	}
	out, xerr := k.Execute(ctx, effectID, params, reg.Env)
	return record(ctx, s, step(m, "outcome"), effectID, out, xerr)
}

func record(ctx context.Context, s store.Store, m store.Meta, effectID string, out json.RawMessage, xerr error) error {
	d := eventlog.EffectData{EffectID: effectID, Outcome: out}
	typ := "effect_executed"
	if xerr != nil {
		typ, d.Reasons = "effect_failed", []string{xerr.Error()}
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

// Recover: on daemon start, for every effect left "approved" with an execution attempt in flight,
// call Reconcile and record the real outcome. A kind without Reconcile is recorded as failed
// (the outcome is unknown; a human decides). Not-yet-done reconciles are left in flight.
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
		k, ok := reg.Get(ef.Kind)
		if !ok || k.Reconcile == nil {
			err := record(ctx, s, step(m, "recover:"+id), id, nil, errors.New("interrupted mid-execution; no reconciler, outcome unknown"))
			if err != nil && !isCode(err, "EFFECT_FAILED") {
				errs = append(errs, err)
			}
			continue
		}
		done, out, rerr := k.Reconcile(ctx, id, reg.Env)
		if rerr != nil {
			errs = append(errs, rerr)
			continue
		}
		if done {
			if err := record(ctx, s, step(m, "recover:"+id), id, out, nil); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

func isCode(err error, c string) bool {
	var e *efkerr.Error
	return errors.As(err, &e) && e.Code == c
}

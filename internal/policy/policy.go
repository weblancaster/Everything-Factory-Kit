// Package policy runs code checks over proposed effects. Checks are pure and configured
// only from human-approved factory.yaml; agents can't touch them.
package policy

import (
	"encoding/json"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

type Reversibility int

const (
	Reversible Reversibility = iota
	Irreversible
	Financial
)

func (r Reversibility) String() string {
	switch r {
	case Reversible:
		return "reversible"
	case Irreversible:
		return "irreversible"
	case Financial:
		return "financial"
	}
	return "unknown"
}

type Proposal struct {
	EffectID   string
	Kind       string
	Rev        Reversibility
	Params     json.RawMessage
	Task       board.Task
	Tier       string
	Autonomous bool
	// Base is the branch a merge proposal targets; recorded on effect_proposed so the board
	// knows where the task merged.
	Base string
}

type Verdict struct {
	Allow    bool
	Reasons  []string
	NeedsYes bool
}

type Facts struct {
	Board board.Board
	Now   time.Time
	Data  map[string]json.RawMessage // pack fact sources, e.g. "trading.account"
}

type Check interface {
	ID() string
	Applies(kind string) bool
	Evaluate(p Proposal, f Facts) (ok bool, reason string)
}

type Engine struct{ checks []Check }

func (e *Engine) Add(c Check) { e.checks = append(e.checks, c) }

// Evaluate runs every applicable check and collects every failing reason. The killswitch
// denies anything irreversible or financial. A panicking check denies (fail closed).
func (e *Engine) Evaluate(p Proposal, f Facts) Verdict {
	var reasons []string
	if f.Board.Killswitch && p.Rev >= Irreversible {
		reasons = append(reasons, "killswitch engaged")
	}
	for _, c := range e.checks {
		if !c.Applies(p.Kind) {
			continue
		}
		if ok, reason := run(c, p, f); !ok {
			reasons = append(reasons, reason)
		}
	}
	needsYes := p.Tier == "HUMAN" ||
		(p.Rev == Financial && !p.Autonomous) ||
		(p.Rev == Irreversible && p.Tier != "AUTO")
	return Verdict{Allow: len(reasons) == 0, Reasons: reasons, NeedsYes: needsYes}
}

func run(c Check, p Proposal, f Facts) (ok bool, reason string) {
	defer func() {
		if recover() != nil {
			ok, reason = false, "check "+c.ID()+" crashed"
		}
	}()
	ok, reason = c.Evaluate(p, f)
	if !ok && reason == "" {
		reason = "check " + c.ID() + " failed"
	}
	return ok, reason
}

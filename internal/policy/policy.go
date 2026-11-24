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
	// HumanOnly and Basis are the Requirement fields of the same proposal (see Requirement).
	HumanOnly bool
	Basis     string
}

// KindFloor is the applied approval floor of one effect kind: effects.<kind>.tier and
// effects.<kind>.self_approve from the human-applied config.
type KindFloor struct{ Tier, SelfApprove string }

// Requirement says whether a proposal needs a yes before it executes.
type Requirement struct {
	// Yes: the plan rule or the kind's floor asks for a yes.
	// HumanOnly: the floor asks for it, so only a human yes satisfies it (never self-approval).
	Yes, HumanOnly bool
	// Basis says why no yes is needed ("" when Yes): "task_grant" when a REVIEWED floor is
	// waived by the task's human-set auto-approve flag, "tier" otherwise.
	Basis string
}

// Basis values recorded on policy executions.
const (
	BasisTier      = "tier"
	BasisTaskGrant = "task_grant"
)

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

type Engine struct {
	checks []Check
	floors map[string]KindFloor
}

func (e *Engine) Add(c Check) { e.checks = append(e.checks, c) }

// SetFloors sets the per-kind approval floors (the applied effects.<kind> entries).
func (e *Engine) SetFloors(m map[string]KindFloor) { e.floors = m }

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
	r := e.Requirement(p)
	return Verdict{Allow: len(reasons) == 0, Reasons: reasons, NeedsYes: r.Yes, HumanOnly: r.HumanOnly, Basis: r.Basis}
}

// Requirement is the approval rule: the plan rule (the plan's tier, financial and irreversible
// effects) OR the kind's applied floor. A floor of HUMAN always needs a human yes; REVIEWED needs
// one unless the task's human-set auto-approve flag is on, its ceiling covers the kind's
// reversibility and effects.<kind>.self_approve is not "false"; AUTO or unset adds nothing; any
// other value needs a yes (fail closed). A plan can only raise the floor, never lower it.
func (e *Engine) Requirement(p Proposal) Requirement {
	plan := p.Tier == "HUMAN" ||
		(p.Rev == Financial && !p.Autonomous) ||
		(p.Rev == Irreversible && p.Tier != "AUTO")
	var fl KindFloor
	if e != nil {
		fl = e.floors[p.Kind]
	}
	rev, revOK := rank(p.Rev)
	ceiling, ceilingOK := board.CeilingRank(p.Task.AutoApprove.Ceiling) // "" is reversible
	grant := p.Task.AutoApprove.Enabled && revOK && ceilingOK && rev <= ceiling && fl.SelfApprove != "false"
	floor := false
	switch fl.Tier {
	case "", "AUTO":
	case "REVIEWED":
		floor = !grant
	default: // HUMAN, and any unknown value (fail closed)
		floor = true
	}
	r := Requirement{Yes: plan || floor, HumanOnly: floor}
	switch {
	case r.Yes:
	case fl.Tier == "REVIEWED": // the grant waived the floor and the plan asks for nothing
		r.Basis = BasisTaskGrant
	default:
		r.Basis = BasisTier
	}
	return r
}

// rank orders reversibility like auto-approve ceilings: reversible < irreversible < financial.
func rank(r Reversibility) (int, bool) {
	switch r {
	case Reversible:
		return 0, true
	case Irreversible:
		return 1, true
	case Financial:
		return 2, true
	}
	return 0, false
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

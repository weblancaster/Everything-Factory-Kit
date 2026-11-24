package policy

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

type fn struct {
	id   string
	kind string
	eval func(Proposal, Facts) (bool, string)
}

func (c fn) ID() string                                  { return c.id }
func (c fn) Applies(k string) bool                       { return c.kind == "" || c.kind == k }
func (c fn) Evaluate(p Proposal, f Facts) (bool, string) { return c.eval(p, f) }

func deny(id, reason string) fn {
	return fn{id: id, eval: func(Proposal, Facts) (bool, string) { return false, reason }}
}

func facts() Facts { return Facts{Board: board.New()} }

func TestKillswitchDeniesIrreversibleAndFinancial(t *testing.T) {
	var e Engine
	f := facts()
	f.Board.Killswitch = true
	for _, rev := range []Reversibility{Irreversible, Financial} {
		if v := e.Evaluate(Proposal{Kind: "k", Rev: rev, Tier: "AUTO", Autonomous: true}, f); v.Allow {
			t.Fatalf("%v allowed under killswitch", rev)
		}
	}
	if v := e.Evaluate(Proposal{Kind: "k", Rev: Reversible, Tier: "AUTO"}, f); !v.Allow {
		t.Fatalf("reversible denied: %+v", v)
	}
}

func TestAllFailingReasonsCollected(t *testing.T) {
	var e Engine
	e.Add(deny("a", "too big"))
	e.Add(fn{id: "ok", eval: func(Proposal, Facts) (bool, string) { return true, "" }})
	e.Add(deny("b", "too often"))
	e.Add(fn{id: "other", kind: "x", eval: func(Proposal, Facts) (bool, string) { return false, "not me" }})
	v := e.Evaluate(Proposal{Kind: "k", Tier: "AUTO"}, facts())
	if v.Allow || len(v.Reasons) != 2 || !strings.Contains(v.Reasons[0], "too big") || !strings.Contains(v.Reasons[1], "too often") {
		t.Fatalf("%+v", v)
	}
}

func TestPanickingCheckFailsClosed(t *testing.T) {
	var e Engine
	e.Add(fn{id: "boom", eval: func(Proposal, Facts) (bool, string) { panic("x") }})
	v := e.Evaluate(Proposal{Kind: "k", Tier: "AUTO", Params: json.RawMessage(`{}`)}, facts())
	if v.Allow || len(v.Reasons) != 1 || v.Reasons[0] != "check boom crashed" {
		t.Fatalf("%+v", v)
	}
}

func TestNeedsYes(t *testing.T) {
	var e Engine
	cases := []struct {
		rev  Reversibility
		tier string
		auto bool
		want bool
	}{
		{Reversible, "HUMAN", false, true},
		{Reversible, "AUTO", false, false},
		{Reversible, "REVIEW", false, false},
		{Financial, "AUTO", false, true},
		{Financial, "AUTO", true, false},
		{Financial, "HUMAN", true, true},
		{Irreversible, "AUTO", false, false},
		{Irreversible, "REVIEW", true, true},
	}
	for _, c := range cases {
		v := e.Evaluate(Proposal{Kind: "k", Rev: c.rev, Tier: c.tier, Autonomous: c.auto}, facts())
		if v.NeedsYes != c.want || !v.Allow {
			t.Errorf("%v/%s/auto=%v: %+v", c.rev, c.tier, c.auto, v)
		}
	}
}

// The applied effects.<kind>.tier is a floor (D1): HUMAN always needs a human yes, REVIEWED
// needs one unless the task's human-set grant covers the kind, AUTO or unset adds nothing, and
// any other value fails closed. Needs-yes = plan rule OR floor rule; HumanOnly = floor rule.
func TestRequirementFloors(t *testing.T) {
	grant := func(enabled bool, ceiling string) board.Task {
		return board.Task{TaskID: "t", AutoApprove: board.AutoApprove{Enabled: enabled, Ceiling: ceiling}}
	}
	none := board.Task{TaskID: "t"}
	cases := []struct {
		name       string
		floor      *KindFloor // nil: the kind has no effects.<kind> entry
		tier       string     // the plan's tier
		rev        Reversibility
		task       board.Task
		killswitch bool
		yes, human bool
		basis      string
	}{
		{"legacy AUTO reversible", nil, "AUTO", Reversible, none, false, false, false, "tier"},
		{"legacy AUTO irreversible", nil, "AUTO", Irreversible, none, false, false, false, "tier"},
		{"legacy REVIEWED reversible", nil, "REVIEWED", Reversible, none, false, false, false, "tier"},
		{"legacy REVIEWED irreversible", nil, "REVIEWED", Irreversible, none, false, true, false, ""},
		{"legacy HUMAN reversible", nil, "HUMAN", Reversible, none, false, true, false, ""},
		{"legacy HUMAN irreversible", nil, "HUMAN", Irreversible, none, false, true, false, ""},
		{"REVIEWED floor, no grant", &KindFloor{Tier: "REVIEWED"}, "AUTO", Reversible, none, false, true, true, ""},
		{"REVIEWED floor, grant reversible covers reversible", &KindFloor{Tier: "REVIEWED"}, "AUTO", Reversible, grant(true, "reversible"), false, false, false, "task_grant"},
		{"REVIEWED floor, empty ceiling means reversible", &KindFloor{Tier: "REVIEWED"}, "REVIEWED", Reversible, grant(true, ""), false, false, false, "task_grant"},
		{"REVIEWED floor, grant reversible below irreversible", &KindFloor{Tier: "REVIEWED"}, "AUTO", Irreversible, grant(true, "reversible"), false, true, true, ""},
		{"REVIEWED floor, grant irreversible covers reversible", &KindFloor{Tier: "REVIEWED"}, "AUTO", Reversible, grant(true, "irreversible"), false, false, false, "task_grant"},
		{"REVIEWED floor, grant but self_approve false", &KindFloor{Tier: "REVIEWED", SelfApprove: "false"}, "AUTO", Reversible, grant(true, "reversible"), false, true, true, ""},
		{"REVIEWED floor, grant disabled", &KindFloor{Tier: "REVIEWED"}, "AUTO", Reversible, grant(false, "reversible"), false, true, true, ""},
		{"REVIEWED floor, unknown ceiling fails closed", &KindFloor{Tier: "REVIEWED"}, "AUTO", Reversible, grant(true, "everything"), false, true, true, ""},
		{"HUMAN floor ignores the grant", &KindFloor{Tier: "HUMAN"}, "AUTO", Reversible, grant(true, "financial"), false, true, true, ""},
		{"AUTO floor, plan REVIEWED reversible", &KindFloor{Tier: "AUTO"}, "REVIEWED", Reversible, none, false, false, false, "tier"},
		{"AUTO floor cannot lower plan HUMAN", &KindFloor{Tier: "AUTO"}, "HUMAN", Reversible, none, false, true, false, ""},
		{"empty floor tier adds nothing", &KindFloor{SelfApprove: "true"}, "AUTO", Reversible, none, false, false, false, "tier"},
		{"unknown floor REVIEW fails closed", &KindFloor{Tier: "REVIEW"}, "AUTO", Reversible, grant(true, "financial"), false, true, true, ""},
		{"killswitch scope unchanged", &KindFloor{Tier: "REVIEWED"}, "AUTO", Reversible, grant(true, "reversible"), true, false, false, "task_grant"},
	}
	for _, c := range cases {
		var e Engine
		if c.floor != nil {
			e.SetFloors(map[string]KindFloor{"k": *c.floor, "other": {Tier: "HUMAN"}})
		}
		p := Proposal{Kind: "k", Rev: c.rev, Tier: c.tier, Task: c.task}
		if r := e.Requirement(p); r.Yes != c.yes || r.HumanOnly != c.human || r.Basis != c.basis {
			t.Errorf("%s: Requirement = %+v, want yes=%v human=%v basis=%q", c.name, r, c.yes, c.human, c.basis)
		}
		f := facts()
		f.Board.Killswitch = c.killswitch
		v := e.Evaluate(p, f)
		if !v.Allow || v.NeedsYes != c.yes || v.HumanOnly != c.human || v.Basis != c.basis {
			t.Errorf("%s: Evaluate = %+v, want allow, yes=%v human=%v basis=%q", c.name, v, c.yes, c.human, c.basis)
		}
	}
}

// A nil engine (no checks, no floors) applies the plan rule only.
func TestRequirementNilEngine(t *testing.T) {
	var e *Engine
	if r := e.Requirement(Proposal{Kind: "k", Rev: Reversible, Tier: "HUMAN"}); !r.Yes || r.HumanOnly {
		t.Fatalf("%+v", r)
	}
	if r := e.Requirement(Proposal{Kind: "k", Rev: Reversible, Tier: "AUTO"}); r.Yes || r.Basis != "tier" {
		t.Fatalf("%+v", r)
	}
}

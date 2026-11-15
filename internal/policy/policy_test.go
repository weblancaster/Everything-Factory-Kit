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

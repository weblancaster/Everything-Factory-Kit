package cli

import (
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

// kindFloors is the approval floor of every effect kind in c: effects.<kind>.tier and
// effects.<kind>.self_approve. A nil config (never applied) has no floors.
func kindFloors(c *config.Config) map[string]policy.KindFloor {
	m := map[string]policy.KindFloor{}
	if c == nil {
		return m
	}
	for k, e := range c.Effects {
		m[k] = policy.KindFloor{Tier: e.Tier, SelfApprove: e.SelfApprove}
	}
	return m
}

// policyFor is the policy engine for the human-applied config: its per-kind floors plus checks.
// It is the only place non-test code builds a policy.Engine (policyfor_test.go guards that), so
// release, pending, approve, the overview and the daemon decide "needs a yes" by one rule.
// Pass the applied baseline, or a config whose safety keys come from it (config.Effective).
func policyFor(applied *config.Config, checks ...policy.Check) *policy.Engine {
	pol := &policy.Engine{}
	pol.SetFloors(kindFloors(applied))
	for _, c := range checks {
		pol.Add(c)
	}
	return pol
}

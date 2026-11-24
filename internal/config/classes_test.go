package config

import "testing"

func TestClass(t *testing.T) {
	c := &Config{Roles: map[string]Role{"engineer": {}, "reviewer": {Checks: "engineer"}}}
	for path, want := range map[string]string{
		"roles.engineer.model":       Operational,
		"roles.engineer.effort":      Operational,
		"roles.reviewer.model":       Safety,
		"roles.ghost.model":          Operational, // not a checker
		"roles.engineer.env_allow":   Safety,
		"roles.engineer.harness":     Safety,
		"gates.commands.test":        Safety,
		"gates.baseline_red":         Safety,
		"limits.lock_wait_ms":        Operational,
		"retries.max_attempts":       Safety,
		"limits.max_workers":         Operational,
		"retries.backoff":            Operational,
		"policies.trade.max_usd":     Safety,
		"effects.git.merge_pr":       Safety,
		"tools.gh":                   Safety, // review #296-4
		"sandbox.mask_credentials":   Safety,
		"nope.key":                   Safety,
		"limits.lock_wait_ms.nested": Safety, // review #296-6
	} {
		if got := Class(path, c); got != want {
			t.Errorf("%s: got %s want %s", path, got, want)
		}
	}
}

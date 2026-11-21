package config

import "testing"

func TestSelfApproveAllowed(t *testing.T) {
	f := false
	tr := true
	for _, c := range []struct {
		name string
		cfg  *Config
		kind string
		rev  string
		want bool
	}{
		{"never applied reversible", nil, "k", "reversible", true},
		{"never applied irreversible", nil, "k", "irreversible", false},
		{"never applied financial", nil, "k", "financial", false},
		{"unknown rev fails closed", nil, "k", "weird", false},
		{"reversible off", &Config{Approvals: Approvals{SelfApprove: SelfApprove{Reversible: &f}}}, "k", "reversible", false},
		{"irreversible on", &Config{Approvals: Approvals{SelfApprove: SelfApprove{Irreversible: &tr}}}, "k", "irreversible", true},
		{"kind true wins", &Config{Effects: map[string]EffectCfg{"k": {SelfApprove: "true"}}}, "k", "financial", true},
		{"kind false wins", &Config{Effects: map[string]EffectCfg{"k": {SelfApprove: "false"}}}, "k", "reversible", false},
		{"kind inherit", &Config{Effects: map[string]EffectCfg{"k": {SelfApprove: "inherit"}}}, "k", "irreversible", false},
	} {
		if got := SelfApproveAllowed(c.cfg, c.kind, c.rev); got != c.want {
			t.Errorf("%s: got %v", c.name, got)
		}
	}
	if JustificationMinChars(nil) != 40 || JustificationMinChars(&Config{Approvals: Approvals{JustificationMinChars: 80}}) != 80 {
		t.Fatal("min chars")
	}
}

func TestSelfApproveKeysAreSafety(t *testing.T) {
	for _, k := range []string{"approvals.self_approve.reversible", "approvals.self_approve.irreversible",
		"approvals.self_approve.financial", "approvals.justification_min_chars", "effects.git.merge_pr.self_approve"} {
		if Class(k, nil) != Safety {
			t.Errorf("%s must be safety", k)
		}
	}
	c := mustParse(t, "approvals:\n  self_approve: {irreversible: true}\n  justification_min_chars: 60\neffects:\n  x: {self_approve: \"false\"}\n")
	if !SelfApproveAllowed(c, "y", "irreversible") || SelfApproveAllowed(c, "x", "reversible") || JustificationMinChars(c) != 60 {
		t.Fatalf("%+v", c.Approvals)
	}
	if _, err := Parse("efk.yaml", []byte("approvals:\n  justification_min_chars: 0\n"), Options{}); err == nil {
		t.Fatal("min chars < 1 accepted")
	}
}

func TestSelfApproveDecision(t *testing.T) {
	f := false
	off := &Config{Approvals: Approvals{SelfApprove: SelfApprove{Reversible: &f, Irreversible: &f, Financial: &f}}}
	on := TaskOverride{Enabled: true, Ceiling: "irreversible"}
	forced := func(v string) *Config {
		c := *off
		c.Effects = map[string]EffectCfg{"k": {SelfApprove: v}}
		return &c
	}
	cases := []struct {
		name    string
		c       *Config
		rev     string
		o       TaskOverride
		allowed bool
		reason  string
	}{
		{"global off, task on", off, "reversible", on, true, "task_override"},
		{"global off, task off", off, "reversible", TaskOverride{}, false, ""},
		{"kind false, task on", forced("false"), "reversible", on, false, ""},
		{"kind true, global off, task off", forced("true"), "irreversible", TaskOverride{}, true, "config"},
		{"ceiling below reversibility", off, "financial", on, false, ""},
		{"unknown reversibility", off, "bogus", on, false, ""},
		{"unknown ceiling", off, "reversible", TaskOverride{Enabled: true, Ceiling: "x"}, false, ""},
		{"global on wins over task", nil, "reversible", TaskOverride{}, true, "config"},
	}
	for _, tc := range cases {
		ok, why := SelfApproveDecision(tc.c, "k", tc.rev, tc.o)
		if ok != tc.allowed || why != tc.reason {
			t.Errorf("%s: got (%v,%q) want (%v,%q)", tc.name, ok, why, tc.allowed, tc.reason)
		}
	}
}

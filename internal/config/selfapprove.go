package config

// Self-approval defaults (mirrored in the schema).
const (
	DefaultJustificationMinChars = 40
)

// SelfApproveAllowed reports whether an agent may approve its own effect of kind with the given
// reversibility ("reversible" | "irreversible" | "financial") under c. c must be the APPLIED
// baseline (nil = never applied → schema defaults), never the file: these keys are safety class.
// A per-kind effects.<kind>.self_approve of "true"/"false" wins over the reversibility default.
func SelfApproveAllowed(c *Config, kind, reversibility string) bool {
	if c != nil {
		switch c.Effects[kind].SelfApprove {
		case "true":
			return true
		case "false":
			return false
		}
	}
	var sa SelfApprove
	if c != nil {
		sa = c.Approvals.SelfApprove
	}
	pick := func(v *bool, def bool) bool {
		if v == nil {
			return def
		}
		return *v
	}
	switch reversibility {
	case "reversible":
		return pick(sa.Reversible, true)
	case "irreversible":
		return pick(sa.Irreversible, false)
	case "financial":
		return pick(sa.Financial, false)
	}
	return false // unknown reversibility: fail closed
}

// JustificationMinChars is the applied minimum length of a self-approval justification.
func JustificationMinChars(c *Config) int {
	if c == nil || c.Approvals.JustificationMinChars <= 0 {
		return DefaultJustificationMinChars
	}
	return c.Approvals.JustificationMinChars
}

// TaskOverride is a task's human-set auto-approve flag: Enabled plus the highest reversibility
// ("reversible" | "irreversible" | "financial") it covers. The zero value is off.
type TaskOverride struct {
	Enabled bool
	Ceiling string
}

// Self-approval reasons recorded on the approval proof.
const (
	SelfApproveReasonConfig       = "config"
	SelfApproveReasonTaskOverride = "task_override"
)

func reversibilityRank(r string) int {
	switch r {
	case "reversible":
		return 0
	case "irreversible":
		return 1
	case "financial":
		return 2
	}
	return -1
}

// SelfApproveDecision decides self-approval and says why, in order: per-kind "false" refuses;
// per-kind "true" allows (config); the applied approvals.self_approve.<reversibility> allows
// (config); an enabled task override whose ceiling covers the reversibility allows
// (task_override); otherwise refused. The override only widens: it never narrows a global "on".
// Unknown reversibility or ceiling fails closed.
func SelfApproveDecision(applied *Config, kind, reversibility string, taskOverride TaskOverride) (bool, string) {
	if applied != nil {
		switch applied.Effects[kind].SelfApprove {
		case "false":
			return false, ""
		case "true":
			return true, SelfApproveReasonConfig
		}
	}
	if SelfApproveAllowed(applied, kind, reversibility) {
		return true, SelfApproveReasonConfig
	}
	rev, ceil := reversibilityRank(reversibility), reversibilityRank(taskOverride.Ceiling)
	if taskOverride.Enabled && rev >= 0 && ceil >= 0 && rev <= ceil {
		return true, SelfApproveReasonTaskOverride
	}
	return false, ""
}

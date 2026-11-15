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

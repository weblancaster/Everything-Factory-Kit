package config

import "strings"

const (
	Operational = "operational"
	Safety      = "safety"
)

// Class returns the class of a dotted key path, read from the schema's x-efk-class.
// The deepest annotated schema node on the path wins. Fails closed: unknown paths are safety.
// roles.<id>.model is safety when role <id> is a checker (has `checks`), operational otherwise.
func Class(path string, c *Config) string {
	parts := strings.Split(path, ".")
	n, class := root(), ""
	for _, p := range parts {
		n = n.sub(p)
		if n == nil {
			return Safety // unknown, or segments past a scalar leaf (review #296-6)
		}
		if n.Class != "" {
			class = n.Class
		}
	}
	switch class {
	case Operational:
		return Operational
	case "role-model":
		if len(parts) == 3 && c != nil && c.Roles[parts[1]].Checks == "" {
			return Operational
		}
	}
	return Safety
}

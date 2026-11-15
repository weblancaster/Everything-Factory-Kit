package config

import (
	"fmt"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Override is one operational value set by --set or EFK_SET_*.
type Override struct {
	Path   string `json:"path"`
	Value  any    `json:"value"`
	Source string `json:"source"` // flag | env
}

func (o Override) String() string { return fmt.Sprintf("%s:%s=%v", o.Source, o.Path, o.Value) }

const envPrefix = "EFK_SET_"

// ParseOverrides reads `--set a.b=c` values and EFK_SET_A__B=c env vars ("__" → ".").
// Values are YAML scalars. Safety keys are refused (CONFIG_OVERRIDE_FORBIDDEN). Flags win over env.
func ParseOverrides(sets, environ []string, c *Config) ([]Override, error) {
	var out []Override
	add := func(kv, src string) error {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || k == "" {
			return efkerr.New("USAGE", fmt.Sprintf("override %q: want key=value", kv))
		}
		if Class(k, c) != Operational {
			return efkerr.New("CONFIG_OVERRIDE_FORBIDDEN", fmt.Sprintf("%s is a safety key; it changes only through `efk apply`", k))
		}
		var val any
		if err := yaml.Unmarshal([]byte(v), &val); err != nil || val == nil {
			val = v
		}
		out = append(out, Override{Path: k, Value: val, Source: src})
		return nil
	}
	for _, e := range environ {
		if !strings.HasPrefix(e, envPrefix) {
			continue
		}
		k, v, _ := strings.Cut(strings.TrimPrefix(e, envPrefix), "=")
		if err := add(strings.ToLower(strings.ReplaceAll(k, "__", "."))+"="+v, SrcEnv); err != nil {
			return nil, err
		}
	}
	for _, s := range sets {
		if err := add(s, SrcFlag); err != nil {
			return nil, err
		}
	}
	return out, nil
}

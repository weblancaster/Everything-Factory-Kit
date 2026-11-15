package config

import (
	"encoding/json"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Source of an effective value.
const (
	SrcDefault = "default"
	SrcFile    = "file"
	SrcApplied = "applied"
	SrcFlag    = "flag"
	SrcEnv     = "env"
)

// Sources maps a dotted leaf path to where its effective value came from.
type Sources map[string]string

// tree converts a Config to nested maps (lists stay leaves).
func tree(c *Config) map[string]any {
	m := map[string]any{}
	if c == nil {
		return m
	}
	b, _ := json.Marshal(c)
	_ = json.Unmarshal(b, &m)
	return m
}

func fromTree(m map[string]any) (*Config, error) {
	b, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	var c Config
	return &c, json.Unmarshal(b, &c)
}

// walk calls fn for every leaf (non-map value) with its path segments.
func walk(m map[string]any, prefix []string, fn func(path []string, v any)) {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		p := append(append([]string(nil), prefix...), k)
		if sub, ok := m[k].(map[string]any); ok {
			walk(sub, p, fn) // empty maps are absent, not leaves
			continue
		}
		if m[k] == nil {
			continue
		}
		fn(p, m[k])
	}
}

func set(m map[string]any, path []string, v any) {
	for _, k := range path[:len(path)-1] {
		sub, ok := m[k].(map[string]any)
		if !ok {
			sub = map[string]any{}
			m[k] = sub
		}
		m = sub
	}
	m[path[len(path)-1]] = v
}

// Flatten returns every leaf as dotted path → value.
func Flatten(c *Config) map[string]any {
	out := map[string]any{}
	walk(tree(c), nil, func(p []string, v any) { out[strings.Join(p, ".")] = v })
	return out
}

// defaults builds the tree of schema defaults for named properties.
func defaults() map[string]any {
	m := map[string]any{}
	var rec func(n *node, p []string)
	rec = func(n *node, p []string) {
		for k, c := range n.Properties {
			cp := append(append([]string(nil), p...), k)
			if c.Default != nil {
				set(m, cp, c.Default)
			}
			rec(c, cp)
		}
	}
	rec(root(), nil)
	return m
}

// Effective merges: schema defaults ← operational keys from file ← safety keys from the applied
// baseline (defaults if never applied) ← operational overrides. Safety keys never come from the file.
func Effective(file, applied *Config, ov []Override) (*Config, Sources, error) {
	m, src := defaults(), Sources{}
	cls := checkers(file, applied)
	walk(m, nil, func(p []string, _ any) { src[strings.Join(p, ".")] = SrcDefault })
	walk(tree(file), nil, func(p []string, v any) {
		if k := strings.Join(p, "."); Class(k, cls) == Operational {
			set(m, p, v)
			src[k] = SrcFile
		}
	})
	walk(tree(applied), nil, func(p []string, v any) {
		if k := strings.Join(p, "."); Class(k, cls) == Safety {
			set(m, p, v)
			src[k] = SrcApplied
		}
	})
	for _, o := range ov {
		if Class(o.Path, cls) != Operational { // re-check against applied checkers too
			return nil, nil, efkerr.New("CONFIG_OVERRIDE_FORBIDDEN", o.Path+" is a safety key; it changes only through `efk apply`")
		}
		set(m, strings.Split(o.Path, "."), o.Value)
		src[o.Path] = o.Source
	}
	// Overrides are re-validated as a whole: schema bounds (review #296-3) and checker
	// independence on the merged config (review #296-1), never just on the file.
	if len(ov) > 0 {
		if probs := schemaProblemsValue(m); len(probs) > 0 {
			return nil, nil, problemsErr("effective config", probs)
		}
	}
	c, err := fromTree(m)
	if err != nil {
		return nil, nil, err
	}
	if len(ov) > 0 {
		var ind []Problem
		for _, p := range Semantic(c, nil, Options{}) {
			if p.Code == "CONFIG_CHECKER_NOT_INDEPENDENT" {
				ind = append(ind, p)
			}
		}
		if len(ind) > 0 {
			return nil, nil, problemsErr("effective config", ind)
		}
	}
	return c, src, nil
}

// checkers returns a config whose roles mark every role that is a checker in any of cs, so a
// file that drops `checks:` can't turn a checker's model into an operational key before apply.
func checkers(cs ...*Config) *Config {
	out := &Config{Roles: map[string]Role{}}
	for _, c := range cs {
		if c == nil {
			continue
		}
		for id, r := range c.Roles {
			if r.Checks != "" {
				out.Roles[id] = Role{Checks: r.Checks}
			}
		}
	}
	return out
}

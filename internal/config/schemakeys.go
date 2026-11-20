package config

import (
	"sort"
	"strings"
)

// SchemaKey is one settable or displayable config key, for forms (`efk config schema --json`).
// Template is the docs key (with `*` for map entries); Key is concrete when a role/effect exists.
type SchemaKey struct {
	Key         string `json:"key"`
	Template    string `json:"template"`
	Type        string `json:"type"`
	Enum        []any  `json:"enum,omitempty"`
	Items       string `json:"items,omitempty"`
	Min         *int64 `json:"min,omitempty"`
	Max         *int64 `json:"max,omitempty"`
	Default     any    `json:"default,omitempty"`
	Class       string `json:"class"`
	Description string `json:"description,omitempty"`
	Pattern     string `json:"pattern,omitempty"`
	// Editable is false for maps and for gates/effects/policies/release/sdlc maps (read-only in v1).
	Editable bool `json:"editable"`
	// Approval marks keys that decide agent self-approval (owner decisions).
	Approval bool `json:"approval,omitempty"`
}

// docsLeaves walks the schema like Docs: every annotated node or scalar leaf, with its template path.
func docsLeaves(fn func(path string, n *node)) {
	var rec func(n *node, path string)
	rec = func(n *node, path string) {
		if path != "" && n.Class != "" || path != "" && len(n.Properties) == 0 && n.additional() == nil {
			fn(path, n)
			return
		}
		for k, c := range n.Properties {
			rec(c, strings.TrimPrefix(path+"."+k, "."))
		}
		if a := n.additional(); a != nil {
			rec(a, path+".*")
		}
	}
	rec(root(), "")
}

// settable reports whether the CLI can write a value at a schema node: scalars and string lists.
func settable(n *node) bool {
	switch n.typ() {
	case "string", "integer", "boolean", "number":
		return true
	case "array":
		return n.Items != nil && n.Items.typ() == "string"
	}
	return false
}

// SchemaKeys lists every docs key (template form) plus a concrete copy per existing role and
// effect in c (nil: templates only), with role-model classes resolved per role. Sorted by key.
func SchemaKeys(c *Config) []SchemaKey {
	var out []SchemaKey
	cls := checkers(c)
	docsLeaves(func(path string, n *node) {
		mk := func(key string) SchemaKey {
			k := SchemaKey{Key: key, Template: path, Type: n.typ(), Enum: n.Enum, Default: n.Default,
				Description: n.Description, Min: n.Minimum, Max: n.Maximum}
			if n.Items != nil {
				k.Items = n.Items.typ()
				k.Pattern = n.Items.Pattern
			}
			if n.Pattern != "" {
				k.Pattern = n.Pattern
			}
			k.Class = Class(key, cls)
			if strings.Contains(key, "*") {
				k.Class = n.Class
				if k.Class == "" {
					k.Class = Safety
				}
			}
			k.Editable = settable(n) && !readOnlyV1(path)
			k.Approval = strings.HasPrefix(path, "approvals.") || strings.HasSuffix(path, ".self_approve") || strings.HasSuffix(path, ".autonomous")
			return k
		}
		out = append(out, mk(path))
		if c == nil {
			return
		}
		var ids []string
		switch {
		case strings.HasPrefix(path, "roles.*."):
			for id := range c.Roles {
				ids = append(ids, id)
			}
		case strings.HasPrefix(path, "effects.*."):
			for id := range c.Effects {
				ids = append(ids, id)
			}
		}
		for _, id := range ids {
			out = append(out, mk(strings.Replace(path, "*", id, 1)))
		}
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

// readOnlyV1 keeps gate/effect/policy maps out of the editor (owner decision: read-only in v1).
func readOnlyV1(template string) bool {
	for _, p := range []string{"gates.", "effects.", "policies", "release.", "sdlc.check_fallbacks"} {
		if strings.HasPrefix(template, p) {
			return true
		}
	}
	return false
}

// leafNode resolves a concrete dotted key to its schema node, or nil when it is not a leaf the
// docs list (unknown keys, map nodes below an annotated map, segments past a scalar).
func leafNode(key string) (*node, string) {
	n := root()
	var tmpl []string
	for _, p := range strings.Split(key, ".") {
		if p == "" {
			return nil, ""
		}
		if c, ok := n.Properties[p]; ok {
			n = c
			tmpl = append(tmpl, p)
		} else if a := n.additional(); a != nil {
			n = a
			tmpl = append(tmpl, "*")
		} else {
			return nil, ""
		}
	}
	return n, strings.Join(tmpl, ".")
}

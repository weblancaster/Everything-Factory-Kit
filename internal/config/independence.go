package config

import (
	"fmt"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

// ModelFamily is the vendor family of a model id: last path segment, up to the first '-' or '.'
// ("github-copilot/claude-sonnet-5.5" → "claude"). Port of src/model-family.ts.
func ModelFamily(model string) string {
	tail := strings.ToLower(model[strings.LastIndex(model, "/")+1:])
	if i := strings.IndexAny(tail, "-."); i > 0 {
		return tail[:i]
	}
	return tail
}

var modelInCommand = regexp.MustCompile(`(^|\s)(--model|-m)(\s|=)|\{model\}`)

// Semantic runs the checks the schema can't express. top (optional) locates problems by line.
func Semantic(c *Config, top *yaml.Node, o Options) []Problem {
	var probs []Problem
	line := func(ptr string) int {
		if top == nil {
			return 0
		}
		return lineAt(top, ptr)
	}
	ids := make([]string, 0, len(c.Roles))
	for id := range c.Roles {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	secretOwner := map[string]string{}
	if o.Kinds != nil {
		for k, ec := range c.Effects {
			if _, ok := o.Kinds[k]; !ok {
				probs = append(probs, Problem{"EFFECT_UNKNOWN", line("/effects/" + k), fmt.Sprintf("effects.%s: no enabled pack registers this effect kind", k)})
				continue
			}
			if ec.Enabled {
				for _, s := range o.Kinds[k] {
					secretOwner[s] = k
				}
			}
		}
	}
	for _, id := range ids {
		r := c.Roles[id]
		if r.Command != "" && r.Model != "" {
			probs = append(probs, Problem{"CONFIG_MODEL_IN_COMMAND", line("/roles/" + id + "/command"), fmt.Sprintf("roles.%s: set either command or model, not both", id)})
		} else if r.Command != "" && modelInCommand.MatchString(r.Command) {
			probs = append(probs, Problem{"CONFIG_MODEL_IN_COMMAND", line("/roles/" + id + "/command"), fmt.Sprintf("roles.%s.command embeds a model; use roles.%s.model", id, id)})
		}
		for i, v := range r.EnvAllow {
			if k, ok := secretOwner[v]; ok {
				probs = append(probs, Problem{"EFFECT_SECRET_IN_WORKER_ENV", line(fmt.Sprintf("/roles/%s/env_allow/%d", id, i)), fmt.Sprintf("roles.%s.env_allow: %s is a secret of effect %s; workers never get effect secrets", id, v, k)})
			}
		}
		if r.Checks == "" {
			continue
		}
		checked, ok := c.Roles[r.Checks]
		switch {
		case !ok:
			probs = append(probs, Problem{"CONFIG_INVALID", line("/roles/" + id + "/checks"), fmt.Sprintf("roles.%s.checks: no role %q", id, r.Checks)})
		case r.Model == "" || checked.Model == "":
			probs = append(probs, Problem{"CONFIG_CHECKER_NOT_INDEPENDENT", line("/roles/" + id + "/checks"), fmt.Sprintf("roles.%s checks %s but a model is unset; independence can't be proven", id, r.Checks)})
		case ModelFamily(r.Model) == ModelFamily(checked.Model):
			probs = append(probs, Problem{"CONFIG_CHECKER_NOT_INDEPENDENT", line("/roles/" + id + "/model"), fmt.Sprintf("roles.%s (%s) checks %s (%s): same model family %q", id, r.Model, r.Checks, checked.Model, ModelFamily(r.Model))})
		}
	}
	return probs
}

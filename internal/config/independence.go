package config

import (
	"fmt"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
)

// ModelFamily is the vendor family of a model id, found by vendor tokens anywhere in the id
// ("bedrock/anthropic.claude-sonnet-4" and "github-copilot/claude-sonnet-5.5" → "anthropic").
// Unknown ids return "" and Semantic treats them as not independent (fail closed).
func ModelFamily(model string) string {
	toks := strings.FieldsFunc(strings.ToLower(model), func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
	})
	for _, t := range toks {
		for _, v := range vendors {
			if v.match(t) {
				return v.family
			}
		}
	}
	return ""
}

var openaiO = regexp.MustCompile(`^o\d+$`)

var vendors = []struct {
	family string
	match  func(tok string) bool
}{
	{"anthropic", func(t string) bool { return t == "anthropic" || strings.HasPrefix(t, "claude") }},
	{"openai", func(t string) bool {
		return t == "openai" || strings.HasPrefix(t, "gpt") || t == "chatgpt" || t == "codex" || openaiO.MatchString(t)
	}},
	{"google", func(t string) bool {
		return t == "google" || strings.HasPrefix(t, "gemini") || strings.HasPrefix(t, "gemma")
	}},
	{"meta", func(t string) bool { return t == "meta" || strings.HasPrefix(t, "llama") }},
	{"mistral", func(t string) bool { return t == "mistral" || t == "mistralai" || t == "mixtral" || t == "codestral" }},
	{"deepseek", func(t string) bool { return strings.HasPrefix(t, "deepseek") }},
	{"qwen", func(t string) bool { return strings.HasPrefix(t, "qwen") || t == "alibaba" }},
	{"xai", func(t string) bool { return t == "xai" || strings.HasPrefix(t, "grok") }},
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
	probs = append(probs, daemonLimitProblems(c, line)...)
	probs = append(probs, stallLimitProblems(c, line)...)
	probs = append(probs, worktreeProblems(c, line)...)
	ids := make([]string, 0, len(c.Roles))
	for id := range c.Roles {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	secretOwner := WorkerSecrets(c, o.Kinds)
	if o.Kinds != nil {
		for k := range c.Effects {
			if _, ok := o.Kinds[k]; !ok {
				probs = append(probs, Problem{"EFFECT_UNKNOWN", line("/effects/" + k), fmt.Sprintf("effects.%s: no enabled pack registers this effect kind", k)})
			}
		}
	}
	fbKeys := make([]string, 0, len(c.SDLC.CheckFallbacks))
	for k := range c.SDLC.CheckFallbacks {
		fbKeys = append(fbKeys, k)
	}
	sort.Strings(fbKeys)
	if c.Mode == ModeFolder {
		probs = append(probs, folderProblems(c, top, line)...)
	}
	for _, k := range fbKeys {
		v := c.SDLC.CheckFallbacks[k]
		if k == v {
			probs = append(probs, Problem{"CONFIG_CHECK_FALLBACK_INVALID", line("/sdlc/check_fallbacks/" + k), fmt.Sprintf("sdlc.check_fallbacks.%s maps to itself", k)})
		} else if _, chained := c.SDLC.CheckFallbacks[v]; chained {
			probs = append(probs, Problem{"CONFIG_CHECK_FALLBACK_INVALID", line("/sdlc/check_fallbacks/" + k), fmt.Sprintf("sdlc.check_fallbacks.%s: fallback %q is itself a key; chains are not supported", k, v)})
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
			if why := ReservedEnvReason(v); why != "" && o.RefuseReservedEnv {
				probs = append(probs, Problem{"ENV_ALLOW_RESERVED", line(fmt.Sprintf("/roles/%s/env_allow/%d", id, i)), fmt.Sprintf("roles.%s.env_allow: %s is reserved (%s)", id, v, why)})
			} else if k, ok := secretOwner[v]; ok {
				probs = append(probs, Problem{"EFFECT_SECRET_IN_WORKER_ENV", line(fmt.Sprintf("/roles/%s/env_allow/%d", id, i)), fmt.Sprintf("roles.%s.env_allow: %s is a secret of effect %s; workers never get effect secrets", id, v, k)})
			}
		}
		if r.Harness != "" {
			if a, err := harness.Get(r.Harness); err != nil {
				probs = append(probs, Problem{"HARNESS_UNKNOWN", line("/roles/" + id + "/harness"), fmt.Sprintf("roles.%s.harness: %s", id, err.(*efkerr.Error).Message)})
			} else if r.Model != "" && !a.KnownModel(r.Model) {
				probs = append(probs, Problem{"HARNESS_MODEL_UNKNOWN", line("/roles/" + id + "/model"), fmt.Sprintf("roles.%s.model: %s is not a model %s can run", id, r.Model, r.Harness)})
			} else if r.Harness == "antigravity" && r.Effort != "" && harness.AntigravityEffortConflict(r.Model) {
				probs = append(probs, Problem{"CONFIG_INVALID", line("/roles/" + id + "/effort"), fmt.Sprintf("roles.%s: model %s already encodes an effort level; agy refuses it together with effort %s (use a bare model or unset effort)", id, r.Model, r.Effort)})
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
		case ModelFamily(r.Model) == "" || ModelFamily(checked.Model) == "":
			probs = append(probs, Problem{"CONFIG_CHECKER_NOT_INDEPENDENT", line("/roles/" + id + "/model"), fmt.Sprintf("roles.%s (%s) checks %s (%s): unknown model family; independence can't be proven", id, r.Model, r.Checks, checked.Model)})
		case ModelFamily(r.Model) == ModelFamily(checked.Model):
			probs = append(probs, Problem{"CONFIG_CHECKER_NOT_INDEPENDENT", line("/roles/" + id + "/model"), fmt.Sprintf("roles.%s (%s) checks %s (%s): same model family %q", id, r.Model, r.Checks, checked.Model, ModelFamily(r.Model))})
		}
	}
	return probs
}

// WorkerSecrets maps every secret declared by an enabled effect kind to that kind. Workers must
// never receive any of these names (config check and worker.Env both refuse them).
func WorkerSecrets(c *Config, kinds map[string][]string) map[string]string {
	out := map[string]string{}
	for k, ec := range c.Effects {
		if ec.Enabled {
			for _, s := range kinds[k] {
				out[s] = k
			}
		}
	}
	return out
}

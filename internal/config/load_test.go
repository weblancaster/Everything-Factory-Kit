package config

import (
	"errors"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func code(t *testing.T, err error) (string, string) {
	t.Helper()
	var e *efkerr.Error
	if !errors.As(err, &e) {
		t.Fatalf("want efkerr, got %v", err)
	}
	return e.Code, e.Message
}

const good = `name: demo
roles:
  engineer:
    model: openai/gpt-5.3-codex
  reviewer:
    checks: engineer
    model: claude-sonnet-5.5
retries:
  max_attempts: 3
`

func TestLoadGood(t *testing.T) {
	c, err := Parse("efk.yaml", []byte(good), Options{})
	if err != nil {
		t.Fatal(err)
	}
	if c.Retries.MaxAttempts != 3 || c.Roles["reviewer"].Checks != "engineer" {
		t.Fatalf("%+v", c)
	}
}

func TestLoadUnknownKeyDidYouMean(t *testing.T) {
	src := "name: x\nroles:\n  engineer:\n    modle: gpt-5\n    efort: low\nretris: {}\n"
	_, err := Parse("efk.yaml", []byte(src), Options{})
	c, msg := code(t, err)
	for _, want := range []string{
		`efk.yaml:4 unknown key "modle" (did you mean "model"?)`,
		`efk.yaml:5 unknown key "efort" (did you mean "effort"?)`,
		`efk.yaml:6 unknown key "retris" (did you mean "retries"?)`,
	} {
		if !strings.Contains(msg, want) {
			t.Errorf("missing %q in %s", want, msg)
		}
	}
	if c != "CONFIG_INVALID" {
		t.Fatal(c)
	}
}

func TestLoadSchemaTypeError(t *testing.T) {
	_, err := Parse("efk.yaml", []byte("retries:\n  max_attempts: \"x\"\n"), Options{})
	_, msg := code(t, err)
	if !strings.Contains(msg, "efk.yaml:2 retries.max_attempts") {
		t.Fatal(msg)
	}
}

func TestSemanticCodes(t *testing.T) {
	kinds := Options{Kinds: map[string][]string{"git.merge_pr": {"EFFECT_API_KEY"}}}
	for want, src := range map[string]string{
		"CONFIG_CHECKER_NOT_INDEPENDENT": "roles:\n  e: {model: claude-opus}\n  r: {checks: e, model: anthropic/claude-sonnet}\n",
		"CONFIG_INVALID":                 "roles:\n  r: {checks: ghost, model: x}\n",
		"CONFIG_MODEL_IN_COMMAND":        "roles:\n  e: {command: \"pi --model gpt-5\"}\n",
		"EFFECT_UNKNOWN":                 "effects:\n  social.post: {enabled: true}\n",
		"HARNESS_UNKNOWN":                "roles:\n  e: {harness: cursor}\n",
		"HARNESS_MODEL_UNKNOWN":          "roles:\n  e: {harness: codex, model: claude-opus}\n",
		"EFFECT_SECRET_IN_WORKER_ENV":    "effects:\n  git.merge_pr: {enabled: true}\nroles:\n  e: {env_allow: [PATH, EFFECT_API_KEY]}\n",
	} {
		_, err := Parse("efk.yaml", []byte(src), kinds)
		if c, msg := code(t, err); c != want {
			t.Errorf("%s: got %s (%s)", want, c, msg)
		}
	}
	if _, err := Parse("efk.yaml", []byte("roles:\n  e: {model: claude-opus}\n  r: {checks: e}\n"), Options{}); err == nil {
		t.Fatal("unset checker model must fail")
	}
}

func TestSecretOnlyForEnabledKinds(t *testing.T) {
	kinds := Options{Kinds: map[string][]string{"git.merge_pr": {"EFFECT_API_KEY"}}}
	c, err := Parse("efk.yaml", []byte("effects:\n  git.merge_pr: {enabled: false}\nroles:\n  e: {env_allow: [EFFECT_API_KEY]}\n"), kinds)
	if err != nil {
		t.Fatal(err)
	}
	if len(WorkerSecrets(c, kinds.Kinds)) != 0 {
		t.Fatal("disabled kind contributes no secrets")
	}
	c.Effects["git.merge_pr"] = EffectCfg{Enabled: true}
	if WorkerSecrets(c, kinds.Kinds)["EFFECT_API_KEY"] != "git.merge_pr" {
		t.Fatal("enabled kind secret missing")
	}
}

func TestModelFamily(t *testing.T) {
	for in, want := range map[string]string{"github-copilot/claude-sonnet-5.5": "anthropic", "gpt-5.3-codex": "openai", "o3": "openai"} {
		if got := ModelFamily(in); got != want {
			t.Errorf("%s: %s", in, got)
		}
	}
}

func TestLoadMaxWorkersRange(t *testing.T) {
	for _, n := range []string{"0", "17", "-1"} {
		_, err := Parse("efk.yaml", []byte("limits:\n  max_workers: "+n+"\n"), Options{})
		if c, msg := code(t, err); c != "CONFIG_INVALID" || !strings.Contains(msg, "limits.max_workers") {
			t.Fatalf("%s: %s %s", n, c, msg)
		}
	}
	for _, n := range []string{"1", "16"} {
		if _, err := Parse("efk.yaml", []byte("limits:\n  max_workers: "+n+"\n"), Options{}); err != nil {
			t.Fatalf("%s: %v", n, err)
		}
	}
}

func TestLoadCheckFallbacksValidation(t *testing.T) {
	for _, tc := range []struct{ src, code, want string }{
		{"sdlc:\n  check_fallbacks:\n    ci: ci\n", "CONFIG_CHECK_FALLBACK_INVALID", "maps to itself"},
		{"sdlc:\n  check_fallbacks:\n    ci: local-ci\n    local-ci: x\n", "CONFIG_CHECK_FALLBACK_INVALID", "chain"},
		{"sdlc:\n  check_fallbacks:\n    \"\": local-ci\n", "CONFIG_INVALID", ""},
		{"sdlc:\n  check_fallbacks:\n    ci: \"\"\n", "CONFIG_INVALID", ""},
	} {
		_, err := Parse("efk.yaml", []byte(tc.src), Options{})
		if err == nil {
			t.Errorf("%q accepted", tc.src)
			continue
		}
		c, msg := code(t, err)
		if c != tc.code || !strings.Contains(msg, tc.want) {
			t.Errorf("%q: %s %s", tc.src, c, msg)
		}
	}
	if _, err := Parse("efk.yaml", []byte("sdlc:\n  check_fallbacks:\n    ci: local-ci\n"), Options{}); err != nil {
		t.Fatal(err)
	}
}

// effects.<kind>.tier is an approval floor: only AUTO, REVIEWED or HUMAN load (`efk config
// check` reports anything else as CONFIG_INVALID instead of failing closed at release).
func TestLoadEffectTierEnum(t *testing.T) {
	kinds := Options{Kinds: map[string][]string{"git.merge_pr": nil}}
	_, err := Parse("efk.yaml", []byte("effects:\n  git.merge_pr: {enabled: true, tier: REVIEW}\n"), kinds)
	if err == nil {
		t.Fatal("tier: REVIEW accepted")
	}
	if c, msg := code(t, err); c != "CONFIG_INVALID" || !strings.Contains(msg, "effects.git.merge_pr.tier") {
		t.Fatalf("%s %s", c, msg)
	}
	for _, tier := range []string{"AUTO", "REVIEWED", "HUMAN"} {
		c, err := Parse("efk.yaml", []byte("effects:\n  git.merge_pr: {enabled: true, tier: "+tier+"}\n"), kinds)
		if err != nil || c.Effects["git.merge_pr"].Tier != tier {
			t.Fatalf("%s: %v", tier, err)
		}
	}
}

func TestAntigravityModelEffort(t *testing.T) {
	for name, c := range map[string]struct{ src, want string }{
		"unknown model":          {"roles:\n  e: {harness: antigravity, model: gpt-5}\n", "HARNESS_MODEL_UNKNOWN"},
		"suffix+effort":          {"roles:\n  e: {harness: antigravity, model: gemini-3.8-flash-low, effort: high}\n", "CONFIG_INVALID"},
		"prefixed suffix+effort": {"roles:\n  e: {harness: antigravity, model: google/gemini-3.8-flash-max, effort: low}\n", "CONFIG_INVALID"},
		"suffix no effort":       {"roles:\n  e: {harness: antigravity, model: gemini-3.8-flash-low}\n", ""},
		"bare+effort":            {"roles:\n  e: {harness: antigravity, model: anthropic/claude-sonnet-4.6, effort: high}\n", ""},
	} {
		_, err := Parse("efk.yaml", []byte(c.src), Options{})
		if c.want == "" {
			if err != nil {
				t.Errorf("%s: %v", name, err)
			}
			continue
		}
		if got, msg := code(t, err); got != c.want {
			t.Errorf("%s: got %s (%s), want %s", name, got, msg, c.want)
		}
	}
}

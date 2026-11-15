package config

import (
	"errors"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func errCode(err error) string {
	var e *efkerr.Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// Review #296-1: an operational override can't make a checker share its producer's model family.
func TestEffectiveRechecksIndependence(t *testing.T) {
	file := mustParse(t, "roles:\n  dev: {model: openai/gpt-5}\n  rev: {checks: dev, model: anthropic/claude-x}\n")
	_, _, err := Effective(file, file, []Override{{Path: "roles.dev.model", Value: "anthropic/claude-y", Source: SrcEnv}})
	if errCode(err) != "CONFIG_CHECKER_NOT_INDEPENDENT" {
		t.Fatalf("got %v", err)
	}
}

// Review #296-2: family detection matches vendor tokens anywhere and fails closed.
func TestModelFamilyVendorTokens(t *testing.T) {
	for in, want := range map[string]string{
		"bedrock/anthropic.claude-sonnet-4": "anthropic",
		"anthropic/claude-x":                "anthropic",
		"us.anthropic.claude-opus":          "anthropic",
		"claude_sonnet":                     "anthropic",
		"github-copilot/claude-sonnet-5.5":  "anthropic",
		"openai/gpt-5":                      "openai",
		"o3-mini":                           "openai",
		"azure/o4":                          "openai",
		"gemini-3":                          "google",
		"vertex/google/gemini-2.5-pro":      "google",
		"mystery-model":                     "",
	} {
		if got := ModelFamily(in); got != want {
			t.Errorf("%s: got %q want %q", in, got, want)
		}
	}
	c := &Config{Roles: map[string]Role{"dev": {Model: "mystery-a"}, "rev": {Checks: "dev", Model: "mystery-b"}}}
	if p := Semantic(c, nil, Options{}); len(p) == 0 || p[0].Code != "CONFIG_CHECKER_NOT_INDEPENDENT" {
		t.Fatalf("unknown family must fail closed: %v", p)
	}
}

// Review #296-3: overrides are schema-validated after merging.
func TestOverridesSchemaValidated(t *testing.T) {
	for _, o := range []Override{
		{Path: "limits.lock_wait_ms", Value: 0, Source: SrcFlag},
		{Path: "limits.min_free_disk_mb", Value: -5, Source: SrcEnv},
	} {
		if _, _, err := Effective(nil, nil, []Override{o}); errCode(err) != "CONFIG_INVALID" {
			t.Errorf("%s=%v: %v", o.Path, o.Value, err)
		}
	}
}

// Review #296-4/5: safety, executable and unknown paths can't be overridden.
func TestOverrideForbiddenPaths(t *testing.T) {
	c := &Config{Roles: map[string]Role{"dev": {}, "rev": {Checks: "dev"}}}
	for _, kv := range []string{
		"roles.rev.model=x", "effects.x.enabled=true", "nope.key=1", "tools.gh=/tmp/evil",
		"roles.dev.env_allow=X", "gates.commands.test=true", "limits.lock_wait_ms.x=1",
	} {
		if _, err := ParseOverrides([]string{kv}, nil, c); errCode(err) != "CONFIG_OVERRIDE_FORBIDDEN" {
			t.Errorf("--set %s: %v", kv, err)
		}
	}
	for _, env := range []string{"EFK_SET_TOOLS__GH=/tmp/evil", "EFK_SET_ROLES__REV__MODEL=x", "EFK_SET_RETRIES__MAX_ATTEMPTS=9"} {
		if _, err := ParseOverrides(nil, []string{env}, c); errCode(err) != "CONFIG_OVERRIDE_FORBIDDEN" {
			t.Errorf("%s: %v", env, err)
		}
	}
	if _, err := ParseOverrides([]string{"limits.lock_wait_ms=5000"}, nil, c); err != nil {
		t.Fatal(err)
	}
}

// Review #296-6: segments past an operational scalar are safety.
func TestClassPastScalarIsSafety(t *testing.T) {
	if got := Class("limits.lock_wait_ms.x", nil); got != Safety {
		t.Fatal(got)
	}
}

package cli

import (
	"bytes"
	"strings"
	"testing"
)

func TestActorIdentity(t *testing.T) {
	for _, k := range []string{"EFK_ACTOR_MODEL", "EFK_ACTOR_HARNESS", "EFK_MODEL", "EFK_HARNESS", "PI_MODEL"} {
		t.Setenv(k, "")
	}
	resetIdentity()
	t.Setenv("EFK_ACTOR_MODEL", "claude-opus-4.5")
	t.Setenv("EFK_MODEL", "legacy")
	t.Setenv("EFK_ACTOR_HARNESS", "claude-code")
	var w bytes.Buffer
	m, h := identity(&w)
	if m != "claude-opus-4.5" || h != "claude-code" || w.Len() != 0 {
		t.Fatal(m, h, w.String())
	}

	resetIdentity()
	t.Setenv("EFK_ACTOR_MODEL", "")
	t.Setenv("EFK_ACTOR_HARNESS", "")
	t.Setenv("EFK_MODEL", "")
	t.Setenv("PI_MODEL", "github-copilot/gpt-5")
	t.Setenv("EFK_HARNESS", "pi")
	w.Reset()
	m, h = identity(&w)
	_, _ = identity(&w)
	if m != "github-copilot/gpt-5" || h != "pi" {
		t.Fatal(m, h)
	}
	if strings.Count(w.String(), "deprecated: PI_MODEL") != 1 || strings.Count(w.String(), "deprecated: EFK_HARNESS") != 1 {
		t.Fatalf("%q", w.String())
	}
}

func TestActorIdentityRecorded(t *testing.T) {
	t.Chdir(t.TempDir())
	resetIdentity()
	Register("killswitch", Killswitch)
	if c, _, e := run(t, map[string]string{"EFK_ACTOR_MODEL": "gpt-5", "EFK_ACTOR_HARNESS": "codex"}, "killswitch", "on"); c != 0 {
		t.Fatal(e)
	}
	if a := lastActor(t); a.Model != "gpt-5" || a.Harness != "codex" {
		t.Fatalf("%+v", a)
	}
}

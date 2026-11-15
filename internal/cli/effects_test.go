package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func run(t *testing.T, env map[string]string, args ...string) (int, string, string) {
	t.Helper()
	for k, v := range env {
		t.Setenv(k, v)
	}
	var out, errb bytes.Buffer
	c := Run(append([]string{"efk"}, args...), &out, &errb)
	return c, out.String(), errb.String()
}

func TestEffectsListsKinds(t *testing.T) {
	reg := effect.NewRegistry()
	noop := func(context.Context, string, json.RawMessage, effect.ExecEnv) (json.RawMessage, error) {
		return nil, nil
	}
	_ = reg.Register(effect.Kind{Name: "git.merge_pr", Pack: "sdlc", Schema: []byte(`{}`), Execute: noop})
	_ = reg.Register(effect.Kind{Name: "social.post", Pack: "marketing", Reversibility: effect.Irreversible, Schema: []byte(`{}`), Execute: noop})
	Register("effects", Effects(reg))
	c, out, _ := run(t, nil, "effects")
	if c != 0 || !strings.Contains(out, `{"kind":"git.merge_pr","pack":"sdlc","reversibility":"reversible"}`) ||
		!strings.Contains(out, `"reversibility":"irreversible"`) {
		t.Fatalf("%d %s", c, out)
	}
}

func killswitch(t *testing.T) bool {
	t.Helper()
	b, err := store.Open(".factory", store.Options{}).Board(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return b.Killswitch
}

func TestKillswitch(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("killswitch", Killswitch)
	worker := map[string]string{"EFK_RUN_ID": "r1"}
	if c, _, e := run(t, worker, "killswitch", "on", "--reason", "drill"); c != 0 || !killswitch(t) {
		t.Fatalf("worker on: %d %s", c, e) // stopping is always allowed, even for agents
	}
	if c, _, e := run(t, worker, "killswitch", "off", "--yes"); c == 0 || !strings.Contains(e, "APPROVAL_FROM_WORKER") || !killswitch(t) {
		t.Fatalf("worker off: %d %s", c, e)
	}
	t.Setenv("EFK_RUN_ID", "")
	if c, _, e := run(t, nil, "killswitch", "off"); c == 0 || !strings.Contains(e, "APPROVAL_REQUIRED") || !killswitch(t) {
		t.Fatalf("human off without --yes: %d %s", c, e)
	}
	if c, _, e := run(t, nil, "killswitch", "off", "--yes"); c != 0 || killswitch(t) {
		t.Fatalf("human off: %d %s", c, e)
	}
	if c, _, e := run(t, nil, "killswitch", "sideways"); c != 2 || !strings.Contains(e, "USAGE") {
		t.Fatalf("%d %s", c, e)
	}
}

// Review #295-8: the killswitch says it does not stop reversible effects.
func TestKillswitchStatesScope(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("killswitch", Killswitch)
	c, out, _ := run(t, nil, "killswitch", "on")
	_, _, usage := run(t, nil, "killswitch")
	if c != 0 || !strings.Contains(out, "reversible effects still run") || !strings.Contains(usage, "reversible effects still run") {
		t.Fatalf("%d %s %s", c, out, usage)
	}
}

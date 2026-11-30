package harness

import (
	"encoding/json"
	"errors"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

var update = flag.Bool("update", false, "rewrite golden files")

func inv() Invocation {
	return Invocation{CapsulePath: "/f/runs/r1/capsule.md", RunDir: "/f/runs/r1", Workspace: "/repo"}
}

var models = map[string]string{
	"claude-code": "claude-sonnet-4.6", "codex": "gpt-5.3-codex", "pi": "github-copilot/gpt-5.3-codex",
	"hermes": "anthropic/claude-sonnet-4.6", "antigravity": "gemini-3-pro",
}

func TestGoldenArgv(t *testing.T) {
	for _, id := range IDs() {
		a, err := Get(id)
		if err != nil {
			t.Fatal(err)
		}
		i := inv()
		i.Model, i.Effort = models[id], "high"
		if id == "claude-code" {
			i.Effort = "" // no verified effort flag (review #298-7)
		}
		sp, err := a.Build(i)
		if err != nil {
			t.Fatal(id, err)
		}
		got, _ := json.MarshalIndent(sp.Argv, "", "  ")
		p := filepath.Join("testdata", "argv", id+".golden")
		if *update {
			_ = os.MkdirAll(filepath.Dir(p), 0o755)
			_ = os.WriteFile(p, append(got, '\n'), 0o644)
		}
		want, err := os.ReadFile(p)
		if err != nil || string(want) != string(got)+"\n" {
			t.Errorf("%s argv mismatch (go test -update):\n%s", id, got)
		}
		if !strings.Contains(strings.Join(sp.Argv, " "), "/f/runs/r1/capsule.md") {
			t.Errorf("%s: capsule path missing", id)
		}
	}
}

func TestNoModelNoFlag(t *testing.T) {
	for _, id := range IDs() {
		a, _ := Get(id)
		sp, err := a.Build(inv())
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range sp.Argv {
			if f == "--model" || f == "-m" || f == "--effort" || f == "--thinking" || f == "--reasoning" {
				t.Errorf("%s: %s without a model/effort", id, f)
			}
		}
	}
}

func TestUnknown(t *testing.T) {
	_, err := Get("cursor")
	var e *efkerr.Error
	if !errors.As(err, &e) || e.Code != "HARNESS_UNKNOWN" {
		t.Fatal(err)
	}
}

func TestKnownModel(t *testing.T) {
	cases := []struct {
		id, model string
		ok        bool
	}{
		{"claude-code", "claude-opus-4.5", true}, {"claude-code", "anthropic/claude-sonnet-4.6", true}, {"claude-code", "sonnet", true}, {"claude-code", "gpt-5", false},
		{"codex", "gpt-5.3-codex", true}, {"codex", "o3", true}, {"codex", "openai/gpt-5", true}, {"codex", "claude-opus", false},
		{"antigravity", "gemini-3-pro", true}, {"antigravity", "gpt-5", false},
		{"pi", "github-copilot/gpt-5.3-codex", true}, {"pi", "gpt-5", false},
		{"hermes", "anthropic/claude-sonnet-4.6", true}, {"hermes", "", false},
	}
	for _, c := range cases {
		a, _ := Get(c.id)
		if a.KnownModel(c.model) != c.ok {
			t.Errorf("%s %q: want %v", c.id, c.model, c.ok)
		}
	}
}

func TestMCPWiring(t *testing.T) {
	srv := []MCPServer{{Name: "broker", Command: "efk-paper", Args: []string{"--port", "0"}, Env: map[string]string{"X": "1"}}}
	i := inv()
	i.MCP = srv
	cc, _ := Get("claude-code")
	sp, err := cc.Build(i)
	if err != nil {
		t.Fatal(err)
	}
	cfg := sp.Files["/f/runs/r1/mcp.json"]
	if !strings.Contains(strings.Join(sp.Argv, " "), "--mcp-config /f/runs/r1/mcp.json") || !strings.Contains(string(cfg), `"broker":{"command":"efk-paper","args":["--port","0"],"env":{"X":"1"}}`) {
		t.Fatalf("%v %s", sp.Argv, cfg)
	}
	cx, _ := Get("codex")
	noEnv := inv()
	noEnv.MCP = []MCPServer{{Name: "broker", Command: "efk-paper", Args: []string{"--port", "0"}}}
	sp, _ = cx.Build(noEnv)
	j := strings.Join(sp.Argv, " ")
	if !strings.Contains(j, `-c mcp_servers.broker.command="efk-paper"`) || !strings.Contains(j, `-c mcp_servers.broker.args=["--port","0"]`) {
		t.Fatal(j)
	}
	for _, id := range []string{"codex", "pi", "hermes", "antigravity"} {
		a, _ := Get(id)
		_, err := a.Build(i)
		var e *efkerr.Error
		if !errors.As(err, &e) || e.Code != "HARNESS_MCP_UNSUPPORTED" {
			t.Errorf("%s: %v", id, err)
		}
	}
}

func TestDetectFixtures(t *testing.T) {
	cases := map[string]string{"pi-env.json": "pi", "pi-empty.json": "", "hermes-env.json": "hermes", "hermes-empty.json": ""}
	for file, want := range cases {
		b, err := os.ReadFile(filepath.Join("testdata", "env", file))
		if err != nil {
			t.Fatal(err)
		}
		var env map[string]string
		if err := json.Unmarshal(b, &env); err != nil {
			t.Fatal(err)
		}
		id, _ := Detect(func(k string) string { return env[k] })
		if id != want {
			t.Errorf("%s: got %q want %q", file, id, want)
		}
	}
	id, sig := Detect(func(k string) string { return map[string]string{"CLAUDECODE": "1"}[k] })
	if id != "claude-code" || !reflect.DeepEqual(sig, []string{"CLAUDECODE=1"}) {
		t.Fatal(id, sig)
	}
	ids := IDs()
	if !sort.StringsAreSorted(ids) || len(ids) != 5 {
		t.Fatal(ids)
	}
}

func TestAntigravityModelEffortArgv(t *testing.T) {
	a, _ := Get("antigravity")
	for name, c := range map[string]struct{ model, effort, wantModel, wantEffort string }{
		"google prefix":    {"google/gemini-3.8-flash", "", "gemini-3.8-flash", ""},
		"anthropic prefix": {"anthropic/claude-sonnet-4.6", "", "claude-sonnet-4.6", ""},
		"bare+effort":      {"gemini-3.8-flash", "high", "gemini-3.8-flash", "high"},
		"none":             {"", "", "", ""},
	} {
		i := inv()
		i.Model, i.Effort = c.model, c.effort
		sp, err := a.Build(i)
		if err != nil {
			t.Fatal(name, err)
		}
		flag := func(f string) string {
			for k, v := range sp.Argv {
				if v == f && k+1 < len(sp.Argv) {
					return sp.Argv[k+1]
				}
			}
			return ""
		}
		if got := flag("--model"); got != c.wantModel {
			t.Errorf("%s: --model %q, want %q (%v)", name, got, c.wantModel, sp.Argv)
		}
		if got := flag("--effort"); got != c.wantEffort {
			t.Errorf("%s: --effort %q, want %q (%v)", name, got, c.wantEffort, sp.Argv)
		}
	}
}

func TestAntigravityEffortConflict(t *testing.T) {
	for m, want := range map[string]bool{
		"gemini-3.8-flash-low": true, "google/gemini-3.8-flash-high": true, "claude-x-xhigh": true,
		"anthropic/claude-x-max": true, "gemini-3.8-flash": false, "gemini-3-pro": false,
	} {
		if got := AntigravityEffortConflict(m); got != want {
			t.Errorf("%s: %v, want %v", m, got, want)
		}
	}
}

// Only the verified streaming harnesses (agy, pi) run in NDJSON mode.
func TestNDJSONOnlyForVerifiedHarnesses(t *testing.T) {
	want := map[string]bool{"antigravity": true, "pi": true}
	for _, id := range IDs() {
		a, _ := Get(id)
		model := "gemini-3-pro"
		if id == "pi" || id == "hermes" {
			model = "p/m"
		}
		sp, err := a.Build(Invocation{Model: model, CapsulePath: "/c.md", RunDir: "/r"})
		if err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if sp.NDJSON != want[id] {
			t.Errorf("%s: NDJSON = %v, want %v", id, sp.NDJSON, want[id])
		}
	}
	a, _ := Get("antigravity")
	sp, _ := a.Build(Invocation{CapsulePath: "/c.md"})
	if j := strings.Join(sp.Argv, " "); !strings.HasSuffix(j, "--output-format stream-json") {
		t.Errorf("argv = %s", j)
	}
}

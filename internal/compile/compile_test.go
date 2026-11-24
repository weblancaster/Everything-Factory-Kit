package compile

import (
	"errors"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

var update = flag.Bool("update", false, "rewrite goldens")

func fakePath(bins ...string) func(string) (string, error) {
	return func(b string) (string, error) {
		for _, x := range bins {
			if x == b {
				return "/fake/" + b, nil
			}
		}
		return "", errors.New("not found")
	}
}

func intent(t *testing.T, name string) interview.Intent {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name+".intent.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	in, err := interview.ParseIntent(b)
	if err != nil {
		t.Fatal(err)
	}
	return in
}

func validate(t *testing.T, b []byte) *config.Config {
	t.Helper()
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	kinds := map[string][]string{}
	for _, k := range reg.Kinds() {
		kinds[k.Name] = k.Secrets
	}
	c, err := config.Parse("efk.yaml", b, config.Options{Kinds: kinds})
	if err != nil {
		t.Fatalf("draft does not validate: %v\n%s", err, b)
	}
	return c
}

func TestGoldens(t *testing.T) {
	env := Env{Installed: []string{"sdlc"}, LookPath: fakePath("claude", "codex"), Root: "testdata/repo", Name: "widget",
		Origin: "git@github.com:other/ignored.git", Base: "main"}
	got, err := Compile(intent(t, "sdlc"), env)
	if err != nil {
		t.Fatal(err)
	}
	gp := filepath.Join("testdata", "sdlc.efk.yaml.golden")
	if *update {
		_ = os.WriteFile(gp, got, 0o644)
	}
	want, _ := os.ReadFile(gp)
	if string(got) != string(want) {
		t.Fatalf("golden mismatch (go test -update):\n%s", got)
	}
	validate(t, got)
	for _, p := range []struct{ name, ms string }{{"trading", "M8"}, {"marketing", "M10"}} {
		_, err := Compile(intent(t, p.name), env)
		var e *efkerr.Error
		if !errors.As(err, &e) || e.Code != "PACK_NOT_AVAILABLE" || !strings.Contains(e.Message, p.name) || !strings.Contains(e.Message, p.ms) {
			t.Fatalf("%s: %v", p.name, err)
		}
	}
}

func TestRepoForms(t *testing.T) {
	for in, want := range map[string]string{
		"https://github.com/acme/widget.git": "acme/widget", "https://github.com/acme/widget": "acme/widget",
		"git@github.com:acme/wid.get.git": "acme/wid.get", "ssh://git@github.com/acme/widget.git": "acme/widget",
		"https://gitlab.com/acme/widget.git": "",
	} {
		if got := Repo(in); got != want {
			t.Errorf("%s → %q", in, got)
		}
	}
}

func TestHarnessDetection(t *testing.T) {
	if got := DetectHarnesses(nil, fakePath("codex", "pi")); !reflect.DeepEqual(got, []string{"pi", "codex"}) {
		t.Fatal(got)
	}
	if got := DetectHarnesses([]string{"codex", "hermes"}, fakePath("codex", "pi")); !reflect.DeepEqual(got, []string{"codex", "pi"}) {
		t.Fatal(got)
	}
	// Plain defaults on several PATHs: reviewer always checks engineer with another model family,
	// and the draft always validates.
	for _, bins := range [][]string{nil, {"pi"}, {"hermes"}, {"claude"}, {"codex"}, {"codex", "claude"}} {
		b, err := Compile(Defaults(), Env{Installed: []string{"sdlc"}, LookPath: fakePath(bins...), Root: t.TempDir(), Origin: "https://github.com/a/b"})
		if err != nil {
			t.Fatal(err)
		}
		c := validate(t, b)
		pl, en, rv := c.Roles["planner"], c.Roles["engineer"], c.Roles["reviewer"]
		if pl.Stage != "PLAN" || en.Stage != "PRODUCE" || rv.Checks != "engineer" || config.ModelFamily(rv.Model) == config.ModelFamily(en.Model) {
			t.Fatalf("%v: %+v", bins, c.Roles)
		}
		if len(bins) > 0 && en.Harness != map[string]string{"pi": "pi", "hermes": "hermes", "claude": "claude-code", "codex": "codex"}[bins[0]] && bins[0] != "codex" {
			t.Fatalf("%v: engineer %s", bins, en.Harness)
		}
		if c.SDLC.Repos[0] != "a/b" {
			t.Fatal(c.SDLC)
		}
	}
}

func TestGatesDetection(t *testing.T) {
	d := t.TempDir()
	_ = os.WriteFile(filepath.Join(d, "package.json"), []byte(`{"name":"x","scripts":{"lint":"eslint .","test":"vitest","dev":"vite"}}`), 0o644)
	if g := DetectGates(d); !reflect.DeepEqual(g, map[string]string{"lint": "npm run lint", "test": "npm test"}) {
		t.Fatal(g)
	}
	if g := DetectGates("testdata/repo"); !reflect.DeepEqual(g, map[string]string{"lint": "make lint", "test": "make test", "build": "make build"}) {
		t.Fatal(g)
	}
	e := t.TempDir()
	_ = os.WriteFile(filepath.Join(e, "go.mod"), []byte("module x\n"), 0o644)
	if g := DetectGates(e); g["test"] != "go test ./..." || len(g) != 1 {
		t.Fatal(g)
	}
}

func TestRolesUseListedModels(t *testing.T) {
	listed := map[string][]string{"pi": {"github-copilot/claude-haiku-4.5", "github-copilot/claude-sonnet-5", "github-copilot/claude-sonnet-5.5", "github-copilot/gpt-5.3-codex", "github-copilot/gpt-5.6-sol"}}
	b, err := Compile(Defaults(), Env{Installed: []string{"sdlc"}, LookPath: fakePath("pi", "hermes"), Root: t.TempDir(),
		Origin: "https://github.com/a/b", ListModels: func(h string) []string { return listed[h] }})
	if err != nil {
		t.Fatal(err)
	}
	c := validate(t, b)
	en, rv := c.Roles["engineer"], c.Roles["reviewer"]
	if en.Harness != "pi" || en.Model != "github-copilot/claude-sonnet-5.5" {
		t.Fatalf("engineer %+v", en)
	}
	// hermes can't list models, so the reviewer uses pi's first listed model of another family.
	if rv.Harness != "pi" || rv.Model != "github-copilot/gpt-5.6-sol" {
		t.Fatalf("reviewer %+v", rv)
	}
}

func TestParsePiModels(t *testing.T) {
	out := "provider        model              context\ngithub-copilot  claude-sonnet-5.5  1M\n\ngithub-copilot  gpt-5.6-sol        1M\n"
	if got := ParsePiModels(out); !reflect.DeepEqual(got, []string{"github-copilot/claude-sonnet-5.5", "github-copilot/gpt-5.6-sol"}) {
		t.Fatal(got)
	}
}

func TestCompileListsWorkflows(t *testing.T) {
	in := Defaults()
	in.Workflows = []interview.Workflow{{ID: "a", Name: "N", Trigger: "T", DoneWhen: "D", Steps: []interview.Step{{Do: "x"}}}}
	b, err := Compile(in, Env{Installed: []string{"sdlc"}, LookPath: fakePath("pi", "hermes"), Root: t.TempDir(), Origin: "https://github.com/a/b"})
	if err != nil || !strings.Contains(string(b), "# workflow: N (T)") {
		t.Fatalf("%v %s", err, b)
	}
}

func workflowEnv() Env {
	return Env{Installed: []string{"sdlc"}, LookPath: fakePath("claude", "codex"), Root: "testdata/repo", Name: "widget",
		Origin: "git@github.com:other/ignored.git", Base: "main"}
}

func TestWorkflowGolden(t *testing.T) {
	got, err := Compile(intent(t, "workflow"), workflowEnv())
	if err != nil {
		t.Fatal(err)
	}
	gp := filepath.Join("testdata", "workflow.efk.yaml.golden")
	if *update {
		_ = os.WriteFile(gp, got, 0o644)
	}
	want, _ := os.ReadFile(gp)
	if string(got) != string(want) {
		t.Fatalf("golden mismatch (go test -update):\n%s", got)
	}
	c := validate(t, got)
	for _, id := range []string{"wf-scan-s1", "wf-scan-s3"} {
		if c.Roles[id].Stage != "PRODUCE" {
			t.Fatalf("%s: %+v", id, c.Roles[id])
		}
	}
	if _, ok := c.Roles["wf-scan-s2"]; ok {
		t.Fatal("me step became a role")
	}
	ck, p := c.Roles["wf-scan-check"], c.Roles["wf-scan-s3"]
	if ck.Stage != "VERIFY" || ck.Checks != "wf-scan-s3" || config.ModelFamily(ck.Model) == config.ModelFamily(p.Model) {
		t.Fatalf("checker %+v producer %+v", ck, p)
	}
	for id := range c.Roles {
		if strings.HasPrefix(id, "wf-review-") {
			t.Fatalf("unexpected role %s", id)
		}
	}
	for _, s := range []string{"# workflow: Weekly review: every step is yours; nothing for EFK to run", `you said nobody checks "Daily scan"`} {
		if !strings.Contains(string(got), s) {
			t.Fatalf("missing %q", s)
		}
	}
	for _, id := range []string{"planner", "plan_reviewer", "engineer", "reviewer"} {
		if _, ok := c.Roles[id]; !ok {
			t.Fatalf("pack role %s missing", id)
		}
	}
}

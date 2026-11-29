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
	old := Defaults()
	old.Packs = []string{"marketing"}
	_, err = Compile(old, env)
	var e *efkerr.Error
	if !errors.As(err, &e) || e.Code != "PACK_NOT_AVAILABLE" || !strings.Contains(e.Message, "marketing") {
		t.Fatalf("an older intent naming an uninstalled pack: %v", err)
	}
}

// modeEnv is the compile environment of the tests below: a checkout of acme/widget, in the given mode.
func modeEnv(mode string) Env {
	return Env{Installed: []string{"sdlc"}, LookPath: fakePath("claude", "codex"), Root: "testdata/repo", Name: "widget",
		Origin: "git@github.com:acme/widget.git", Base: "main", Mode: mode}
}

// AC-5: code mode derives the sdlc pack, so an intent that names no packs (every new interview's)
// still compiles the pull-request pipeline, and the merge tier the interview recorded still lands.
func TestCompileWithoutPacksCode(t *testing.T) {
	in := interview.Intent{Goals: []string{"ship reviewed changes"}}
	got, err := Compile(in, modeEnv(config.ModeCode))
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range []string{"\npacks: [sdlc]\n", "\n  gh.pr_create: {enabled: true}\n", "\n  git.merge_pr: {enabled: true, tier: REVIEWED}\n", "\nsdlc:\n  repos: [acme/widget]\n"} {
		if !strings.Contains(string(got), w) {
			t.Errorf("code factory lacks %q:\n%s", w, got)
		}
	}
	if c := validate(t, got); !reflect.DeepEqual(c.Packs, []string{"sdlc"}) || len(c.Effects) != 2 {
		t.Fatalf("%+v", c)
	}
	// The same factory an older intent gets by naming the pack.
	older := in
	older.Packs = []string{"sdlc"}
	if want, err := Compile(older, modeEnv(config.ModeCode)); err != nil || string(want) != string(got) {
		t.Fatalf("packless and packs: [sdlc] differ: %v\n%s\n---\n%s", err, got, want)
	}
	in.Pack = map[string]map[string]string{"sdlc": {"merge_tier": "AUTO"}}
	got, err = Compile(in, modeEnv(config.ModeCode))
	if err != nil || !strings.Contains(string(got), "\n  git.merge_pr: {enabled: true, tier: AUTO}\n") {
		t.Fatalf("%v\n%s", err, got)
	}
}

// AC-6: folder mode needs no pack: no packs, effects or sdlc, even where no pack is installed.
func TestCompileWithoutPacksFolder(t *testing.T) {
	in := interview.Intent{Goals: []string{"keep my notes tidy"}, Pack: map[string]map[string]string{"sdlc": {"merge_tier": "AUTO"}}}
	for _, installed := range [][]string{{"sdlc"}, nil} {
		env := modeEnv(config.ModeFolder)
		env.Installed = installed
		got, err := Compile(in, env)
		if err != nil {
			t.Fatalf("installed %v: %v", installed, err)
		}
		if !strings.Contains(string(got), "\nmode: folder\n") {
			t.Fatalf("no mode: folder:\n%s", got)
		}
		for _, l := range strings.Split(string(got), "\n") {
			if strings.HasPrefix(l, "packs:") || strings.HasPrefix(l, "effects:") || strings.HasPrefix(l, "sdlc:") {
				t.Errorf("installed %v: folder config line %q", installed, l)
			}
		}
		if c := validate(t, got); !c.Folder() || len(c.Packs) != 0 || len(c.Effects) != 0 {
			t.Fatalf("%+v", c)
		}
	}
}

// olderIntentFolder is what c2bf94c's Compile gave for Defaults() (packs: [sdlc]) in folder mode,
// captured from that commit's tree.
const olderIntentFolder = `# EFK factory config, compiled from your intent. Safety keys only take effect after ` + "`" + `efk apply` + "`" + `.
# Reference: docs/reference-config.md
# goal: ship changes to this repo through reviewed, gated pull requests
name: "widget"
# folder: plain files and no git; each task writes into its own run folder outputs/<workflow>/<UTC time>-<task>/,
# and its verified output waits for your approval there (nothing is pushed, merged or copied).
mode: folder
packs: [sdlc]
roles:
  # PLAN: turns a goal or ` + "`" + `efk ask` + "`" + ` request into a plan file (plans still need approval).
  planner:
    stage: PLAN
    harness: claude-code
    model: claude-sonnet-4-5
    env_allow: [PATH, HOME]
  # PLAN_REVIEW: reviews each plan added with ` + "`" + `efk plan add` + "`" + ` (PASS queues it; BLOCK waits for a human). Remove this role to opt out.
  plan_reviewer:
    stage: PLAN_REVIEW
    harness: codex
    model: gpt-5
    env_allow: [PATH, HOME]
  # PRODUCE: one harness run per task; writes its output into the task's run folder under outputs/.
  engineer:
    stage: PRODUCE
    harness: claude-code
    model: claude-sonnet-4-5
    env_allow: [PATH, HOME]
  # VERIFY: checks the engineer's work with a model of another family.
  reviewer:
    stage: VERIFY
    checks: engineer
    harness: codex
    model: gpt-5
    env_allow: [PATH, HOME]
gates:
  # EFK runs these (never the worker) in each task's run folder, before you approve its output.
  commands:
    test: "true"  # replace with a check on your output, e.g. test -s shortlist.csv
`

// AC-7: an intent an older efk wrote still compiles as it did. packs: [sdlc] in folder mode is the
// output c2bf94c gave (the code-mode and workflow goldens above and in folder_test.go pin the rest),
// and an intent naming a pack this efk does not build is still refused, in either mode.
func TestCompileOlderIntentUnchanged(t *testing.T) {
	older := Defaults()
	older.Packs = []string{"sdlc"}
	got, err := Compile(older, modeEnv(config.ModeFolder))
	if err != nil || string(got) != olderIntentFolder {
		t.Fatalf("%v\n%s", err, got)
	}
	older.Packs = []string{"marketing"}
	for _, mode := range []string{config.ModeCode, config.ModeFolder} {
		_, err := Compile(older, modeEnv(mode))
		var e *efkerr.Error
		if !errors.As(err, &e) || e.Code != "PACK_NOT_AVAILABLE" || !strings.Contains(e.Message, "marketing") {
			t.Fatalf("%s: an older intent naming an uninstalled pack: %v", mode, err)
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

// Compile adds sdlc to a copy of the intent's packs, never to the caller's: an intent whose Packs is
// the front of a longer slice leaves the rest of that slice as it was.
func TestCompileLeavesTheCallersPacksAlone(t *testing.T) {
	backing := []string{"legacy", "KEEP"}
	in := interview.Intent{Goals: []string{"ship reviewed changes"}, Packs: backing[:1]}
	env := modeEnv(config.ModeCode)
	env.Installed = []string{"sdlc", "legacy"}
	got, err := Compile(in, env)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), "\npacks: [legacy, sdlc]\n") {
		t.Fatalf("an older intent's pack stays, and code mode adds sdlc:\n%s", got)
	}
	if backing[1] != "KEEP" || len(in.Packs) != 1 {
		t.Fatalf("Compile wrote into the caller's packs: %v %v", backing, in.Packs)
	}
}

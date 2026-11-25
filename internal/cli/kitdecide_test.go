package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

// decideSetup is a fresh factory dir with an intent, offline discover (catalogue only) and kit.
func decideSetup(t *testing.T) discOut {
	t.Helper()
	discSetup(t, &cliSrc{fail: true})
	Register("kit", Kit(effect.NewRegistry()))
	d := discJSON(t)
	if len(d.Recommendations) < 2 {
		t.Fatalf("want at least 2 recommendations: %+v", d)
	}
	return d
}

func recOf(t *testing.T, d discOut, id string) discRec {
	t.Helper()
	for _, r := range d.Recommendations {
		if r.ID == id {
			return r
		}
	}
	t.Fatalf("%s not in %+v", id, d.Recommendations)
	return discRec{}
}

// The human's no is recorded: decline logs kit_declined, discover then shows the item declined
// and no longer undecided, and a repeat decline appends nothing.
func TestKitDeclineRecordsTheHumansNo(t *testing.T) {
	d := decideSetup(t)
	id := d.Recommendations[0].ID
	c, out, e := run(t, nil, "kit", "decline", id)
	if c != 0 || !strings.Contains(out, `"declined":true`) || kitEvents(t, "kit_declined") != 1 {
		t.Fatal(c, out, e)
	}
	d = discJSON(t)
	if recOf(t, d, id).Decision != "declined" || strings.Contains(","+strings.Join(d.Undecided, ",")+",", ","+id+",") {
		t.Fatalf("%+v", d)
	}
	c, out, e = run(t, nil, "kit", "decline", id)
	if c != 0 || !strings.Contains(out, `"already":true`) || kitEvents(t, "kit_declined") != 1 {
		t.Fatal(c, out, e)
	}
}

// Only a recommendation can be declined; an installed one is taken out with kit remove; workers
// cannot decide for the human.
func TestKitDeclineRefuses(t *testing.T) {
	d := decideSetup(t)
	if c, _, e := run(t, nil, "kit", "decline", "nope"); c == 0 || !strings.Contains(e, "KIT_NOT_SUGGESTED") {
		t.Fatal(c, e)
	}
	id := d.Recommendations[1].ID
	if c, _, e := run(t, nil, "kit", "add", id); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "kit", "decline", id); c == 0 || !strings.Contains(e, "KIT_INSTALLED") || !strings.Contains(e, "efk kit remove "+id) {
		t.Fatal(c, e)
	}
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "x"}, "kit", "decline", d.Recommendations[0].ID); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatal(c, e)
	}
	if kitEvents(t, "kit_declined") != 0 {
		t.Fatal("refused declines were recorded")
	}
}

// offlineDiscover registers discover (catalogue only: every source offline) and kit.
func offlineDiscover(t *testing.T) {
	t.Helper()
	old := discoverSrc
	discoverSrc = &cliSrc{fail: true}
	t.Cleanup(func() { discoverSrc = old })
	Register("discover", Discover)
	Register("kit", Kit(effect.NewRegistry()))
}

// declineAll runs discover for factory dir and records a decline for each undecided item.
func declineAll(t *testing.T, dir string) {
	t.Helper()
	d := discJSON(t, "--dir", dir)
	if len(d.Undecided) == 0 {
		t.Fatalf("nothing to decide in %s: %+v", dir, d)
	}
	for _, id := range d.Undecided {
		if c, _, e := run(t, nil, "kit", "decline", id, "--dir", dir); c != 0 {
			t.Fatal(e)
		}
	}
}

// initRepo turns the discSetup dir into a git checkout init can compile (sdlc pack, origin).
func initRepo(t *testing.T) {
	t.Helper()
	gitT(t, "init", "-q", "-b", "main")
	gitT(t, "remote", "add", "origin", "git@github.com:acme/widget.git")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("init", Init(reg))
	bin := t.TempDir()
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte("#!/bin/sh\n"), 0o755)
	_ = os.WriteFile(filepath.Join(bin, "pi"), []byte("#!/bin/sh\n"), 0o755)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+filepath.Dir(gitPath(t)))
}

// efk init --from-intent waits for the human: it refuses until efk discover ran for this very
// intent and every recommendation is accepted or declined, then compiles.
func TestInitFromIntentWaitsForKitDecisions(t *testing.T) {
	discSetup(t, &cliSrc{fail: true})
	Register("kit", Kit(effect.NewRegistry()))
	initRepo(t)
	if _, err := recordIntent(".factory", []byte(discIntent)); err != nil { // what `efk interview done` records
		t.Fatal(err)
	}
	initCmd := []string{"init", "--mode", "code", "--from-intent", ".factory/intent.yaml"}
	if c, _, e := run(t, nil, initCmd...); c == 0 || !strings.Contains(e, "DISCOVER_REQUIRED") {
		t.Fatal(c, e)
	}
	d := discJSON(t)
	if len(d.Undecided) < 2 {
		t.Fatalf("%+v", d)
	}
	c, _, e := run(t, nil, initCmd...)
	if c == 0 || !strings.Contains(e, "KIT_UNDECIDED") || !strings.Contains(e, strings.Join(d.Undecided, ", ")) || exists(".factory/efk.yaml") {
		t.Fatal(c, e)
	}
	accepted := d.Undecided[0]
	if c, _, e := run(t, nil, "kit", "add", accepted); c != 0 {
		t.Fatal(e)
	}
	for _, id := range d.Undecided[1 : len(d.Undecided)-1] {
		if c, _, e := run(t, nil, "kit", "decline", id); c != 0 {
			t.Fatal(e)
		}
	}
	last := d.Undecided[len(d.Undecided)-1]
	if c, _, e := run(t, nil, initCmd...); c == 0 || !strings.Contains(e, "KIT_UNDECIDED") || !strings.Contains(e, ": "+last) {
		t.Fatal(c, e)
	}
	// An accepted catalogue item drops out of the next run's suggestions but stays listed as accepted;
	// the slot it frees may surface a new recommendation, which waits for the human too.
	d = discJSON(t)
	if recOf(t, d, accepted).Decision != "accepted" || recOf(t, d, last).Decision != "undecided" {
		t.Fatalf("%+v", d)
	}
	for _, id := range d.Undecided {
		if c, _, e := run(t, nil, "kit", "decline", id); c != 0 {
			t.Fatal(e)
		}
	}
	// The intent changed since discover: discover again first.
	orig, _ := os.ReadFile(".factory/intent.yaml")
	changed := append(append([]byte(nil), orig...), "constraints: [none]\n"...)
	_ = os.WriteFile(".factory/intent.yaml", changed, 0o644)
	if _, err := recordIntent(".factory", changed); err != nil {
		t.Fatal(err)
	}
	if c, _, e := run(t, nil, initCmd...); c == 0 || !strings.Contains(e, "DISCOVER_REQUIRED") || !strings.Contains(e, "changed") {
		t.Fatal(c, e)
	}
	_ = os.WriteFile(".factory/intent.yaml", orig, 0o644)
	if c, out, e := run(t, nil, initCmd...); c != 0 || !exists(".factory/efk.yaml") {
		t.Fatal(c, out, e)
	}
}

func TestDiscoverNext(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, c := range []struct {
		dir       string
		undecided int
		want      string
	}{
		{".factory", 2, askHuman + "; then: efk init --from-intent .factory/intent.yaml"},
		{".factory", 0, "efk init --from-intent .factory/intent.yaml"},
		{"wf", 1, askHuman + "; then: efk init --dir wf --from-intent wf/intent.yaml"},
	} {
		if got := discoverNext(c.dir, c.undecided); got != c.want {
			t.Errorf("%s %d: %q", c.dir, c.undecided, got)
		}
	}
	_ = os.MkdirAll("set", 0o755)
	_ = os.WriteFile("set/efk.yaml", []byte("x"), 0o644)
	if discoverNext("set", 1) != askHuman || discoverNext("set", 0) != "" {
		t.Fatal(discoverNext("set", 1), discoverNext("set", 0))
	}
}

// The text form says the same: each undecided item with its question and both answers' commands,
// decided ones marked, what still waits, and what to do next.
func TestDiscoverTextAsksHuman(t *testing.T) {
	d := decideSetup(t)
	a, b := d.Recommendations[0], d.Recommendations[1]
	if c, _, e := run(t, nil, "kit", "decline", a.ID); c != 0 {
		t.Fatal(e)
	}
	c, out, e := run(t, nil, "discover")
	if c != 0 {
		t.Fatal(e)
	}
	var rest []string
	for _, r := range d.Recommendations[1:] {
		rest = append(rest, r.ID)
	}
	for _, w := range []string{
		"[catalogue] " + a.Name + ": " + a.Why + " (" + a.Source + ") [declined]\n[",
		"[catalogue] " + b.Name + ": " + b.Why + " (" + b.Source + ") [undecided]\n    ask: " + b.Ask + "\n    install: " + *b.Install + "\n    decline: efk kit decline " + b.ID + "\n",
		"\nundecided: " + strings.Join(rest, ", ") + "\n",
		"\nnext: " + askHuman + "; then: efk init --from-intent .factory/intent.yaml\n",
	} {
		if !strings.Contains(out, w) {
			t.Fatalf("missing %q in:\n%s", w, out)
		}
	}
	if strings.Contains(out, "ask: "+a.Ask) {
		t.Fatalf("decided item still asked:\n%s", out)
	}
}

// wfInitSetup is initRepo with the compile package's workflow intent, recorded as `efk interview
// done` records it, discovered and fully declined.
func wfInitSetup(t *testing.T) {
	t.Helper()
	intent, err := os.ReadFile("../compile/testdata/workflow.intent.yaml")
	if err != nil {
		t.Fatal(err)
	}
	discSetup(t, &cliSrc{fail: true})
	Register("kit", Kit(effect.NewRegistry()))
	initRepo(t)
	if err := os.WriteFile(".factory/intent.yaml", intent, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := recordIntent(".factory", intent); err != nil {
		t.Fatal(err)
	}
	for _, id := range discJSON(t).Undecided {
		if c, _, e := run(t, nil, "kit", "decline", id); c != 0 {
			t.Fatal(e)
		}
	}
}

func TestInitWritesWorkflowPlans(t *testing.T) {
	wfInitSetup(t)
	c, out, e := run(t, nil, "init", "--mode", "code", "--from-intent", ".factory/intent.yaml")
	if c != 0 {
		t.Fatal(c, out, e)
	}
	p1, p2 := ".factory/workflows/scan.part1.plan.yaml", ".factory/workflows/scan.part2.plan.yaml"
	var res struct {
		Plans []string `json:"workflow_plans"`
		Next  string   `json:"next"`
	}
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err, out)
	}
	if !slices.Equal(res.Plans, []string{p1, p2}) || !strings.Contains(res.Next, "efk plan add "+p1) ||
		!strings.Contains(res.Next, "setup ends here. When the human asks: efk apply") {
		t.Fatalf("%+v", res)
	}
	for _, p := range []string{p1, p2, ".factory/efk.yaml"} {
		if !exists(p) {
			t.Fatal("missing", p)
		}
	}
	if m, _ := filepath.Glob(".factory/workflows/.*"); len(m) != 0 {
		t.Fatal("temp files left", m)
	}
}

// A recorded intent with no workflows writes no plan templates, and init's next step stops at the
// config review.
func TestInitNoWorkflowsWritesNoWorkflowPlans(t *testing.T) {
	discSetup(t, &cliSrc{fail: true})
	Register("kit", Kit(effect.NewRegistry()))
	initRepo(t)
	if _, err := recordIntent(".factory", []byte(discIntent)); err != nil {
		t.Fatal(err)
	}
	for _, id := range discJSON(t).Undecided {
		if c, _, e := run(t, nil, "kit", "decline", id); c != 0 {
			t.Fatal(e)
		}
	}
	c, out, e := run(t, nil, "init", "--mode", "code")
	if c != 0 {
		t.Fatal(c, out, e)
	}
	if exists(".factory/workflows") || strings.Contains(out, "workflow_plans") || strings.Contains(out, "plan add") ||
		!strings.Contains(out, "setup ends here") {
		t.Fatal(out)
	}
}

func TestInitRefusesExistingWorkflowPlan(t *testing.T) {
	wfInitSetup(t)
	if err := os.MkdirAll(".factory/workflows", 0o755); err != nil {
		t.Fatal(err)
	}
	p := ".factory/workflows/scan.part1.plan.yaml"
	if err := os.WriteFile(p, []byte("mine\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	c, _, e := run(t, nil, "init", "--mode", "code", "--from-intent", ".factory/intent.yaml")
	if c == 0 || !strings.Contains(e, "FACTORY_EXISTS") || !strings.Contains(e, p) {
		t.Fatal(c, e)
	}
	if b, _ := os.ReadFile(p); string(b) != "mine\n" || exists(".factory/efk.yaml") || exists(".factory/workflows/scan.part2.plan.yaml") {
		t.Fatalf("%q", b)
	}
}

func TestInitWorkflowsPathIsFile(t *testing.T) {
	wfInitSetup(t)
	if err := os.WriteFile(".factory/workflows", []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	c, _, e := run(t, nil, "init", "--mode", "code", "--from-intent", ".factory/intent.yaml")
	if c == 0 || exists(".factory/efk.yaml") || strings.Contains(e, "INTENT_") { // refused by the path, not the intent gate
		t.Fatal(c, e)
	}
	if b, _ := os.ReadFile(".factory/workflows"); string(b) != "x" {
		t.Fatal("overwritten")
	}
}

func TestProduceRoleSkipsWorkflowRoles(t *testing.T) {
	mk := func(roles map[string]string) *config.Config {
		c := &config.Config{Roles: map[string]config.Role{}}
		for id, st := range roles {
			c.Roles[id] = config.Role{Stage: st}
		}
		return c
	}
	for _, tc := range []struct {
		roles map[string]string
		want  string
	}{
		{map[string]string{"engineer": "PRODUCE", "wf-alpha-s1": "PRODUCE", "wf-alpha-check": "VERIFY"}, "engineer"},
		{map[string]string{"wf-alpha-s1": "PRODUCE", "zeta": "PRODUCE"}, "zeta"},
		{map[string]string{"wf-alpha-s1": "PRODUCE"}, ""},
		{map[string]string{"wf-alpha-s1": "PRODUCE", "beta-s1": "PRODUCE"}, "beta-s1"},
	} {
		if got := produceRole(mk(tc.roles)); got != tc.want {
			t.Errorf("%v: got %q want %q", tc.roles, got, tc.want)
		}
	}
}

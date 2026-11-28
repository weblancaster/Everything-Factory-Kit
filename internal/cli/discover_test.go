package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/discover"
)

type cliSrc struct {
	pages map[string]string
	fail  bool
	n     int
}

func (c *cliSrc) Get(_ context.Context, u string) (int, []byte, error) {
	c.n++
	if c.fail {
		return 0, nil, errors.New("offline")
	}
	if p, ok := c.pages[u]; ok {
		return 200, []byte(p), nil
	}
	return 404, nil, nil
}

var _ discover.Source = (*cliSrc)(nil)

const discIntent = "packs: [sdlc]\ngoals: [\"ship reviewed changes\"]\n"

func discSetup(t *testing.T, src discover.Source) (repo, home string) {
	t.Helper()
	repo, home = t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Chdir(repo)
	if err := os.MkdirAll(".factory", 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(".factory/intent.yaml", []byte(discIntent), 0o644); err != nil {
		t.Fatal(err)
	}
	old := discoverSrc
	discoverSrc = src
	t.Cleanup(func() { discoverSrc = old })
	Register("discover", Discover)
	Register("interview", sdlcInterview())
	return repo, home
}

func TestDiscoverNoIntent(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("discover", Discover)
	c, _, e := run(t, nil, "discover")
	if c == 0 || !strings.Contains(e, "DISCOVER_NO_INTENT") || !strings.Contains(e, "efk interview start") {
		t.Fatal(c, e)
	}
}

func TestDiscoverOffline(t *testing.T) {
	discSetup(t, &cliSrc{fail: true})
	c, out, e := run(t, nil, "discover", "--json")
	if c != 0 {
		t.Fatal(e)
	}
	if !strings.Contains(out, `"skills.sh"`) || !strings.Contains(out, `"mcpservers.org"`) || !strings.Contains(out, `"kind":"catalogue"`) ||
		strings.Contains(out, `"kind":"skill"`) || strings.Contains(out, `"kind":"mcp"`) {
		t.Fatal(out)
	}
}

func TestDiscoverRecordsSuggested(t *testing.T) {
	discSetup(t, &cliSrc{fail: true})
	if c, _, e := run(t, nil, "discover"); c != 0 {
		t.Fatal(e)
	}
	log, _ := os.ReadFile(".factory/events.jsonl")
	n := strings.Count(string(log), `"event":"kit_suggested"`)
	if n == 0 || strings.Contains(string(log), "kit_installed") {
		t.Fatalf("suggested=%d\n%s", n, log)
	}
	// Re-run: no duplicate events.
	if c, _, e := run(t, nil, "discover"); c != 0 {
		t.Fatal(e)
	}
	log2, _ := os.ReadFile(".factory/events.jsonl")
	if strings.Count(string(log2), `"event":"kit_suggested"`) != n {
		t.Fatal("duplicate kit_suggested events")
	}
	if c, out, _ := run(t, nil, "board"); c == 0 && strings.Contains(out, "kit_installed") {
		t.Fatal(out)
	}
}

func TestDiscoverWritesNothingOutside(t *testing.T) {
	repo, home := discSetup(t, &cliSrc{pages: map[string]string{}})
	before, _ := filepath.Glob("*")
	if c, _, e := run(t, nil, "discover"); c != 0 {
		t.Fatal(e)
	}
	if h, _ := os.ReadDir(home); len(h) != 0 {
		t.Fatalf("HOME not empty: %v", h)
	}
	after, _ := filepath.Glob("*")
	if len(after) != len(before) {
		t.Fatalf("repo root changed: %v -> %v (%s)", before, after, repo)
	}
}

func TestDiscoverCache(t *testing.T) {
	src := &cliSrc{pages: map[string]string{
		"https://www.skills.sh/official":                                             `<a href="/anthropics">a</a>`,
		"https://raw.githubusercontent.com/wong2/awesome-mcp-servers/main/README.md": "## Official Servers\n- **[GitHub](https://g)** - repos\n## Community Servers\n",
	}}
	discSetup(t, src)
	if c, _, e := run(t, nil, "discover"); c != 0 {
		t.Fatal(e)
	}
	n := src.n
	if c, _, e := run(t, nil, "discover"); c != 0 {
		t.Fatal(e)
	}
	// Only the uncached search calls (not the official list or README) repeat.
	if src.n-n != 3 && src.n-n != 1 && src.n-n != 2 {
		t.Fatal(n, src.n)
	}
	if _, err := os.Stat(".factory/cache/skills-official.json"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(".factory/cache/mcp-official.md"); err != nil {
		t.Fatal(err)
	}
}

// discover reads each candidate skill from its repo's codeload archive (the injected Archive), the
// source `kit add` installs from, so a skill in a plugins/ layout is offered.
func TestDiscoverReadsSkillsFromArchive(t *testing.T) {
	const archiveURL = "https://codeload.github.com/google-labs-code/stitch-skills/tar.gz/HEAD"
	discSetup(t, &cliSrc{pages: map[string]string{
		"https://www.skills.sh/official":             `<a href="/google-labs-code">g</a>`,
		"https://www.skills.sh/api/search?q=testing": `{"skills":[{"id":"google-labs-code/stitch-skills/ui-testing","source":"google-labs-code/stitch-skills","skillId":"ui-testing","name":"ui-testing","installs":50}]}`,
	}})
	md := "---\nname: ui-testing\ndescription: Test screens.\n---\n# ui-testing\n"
	arc := tarOf(t, []fileEnt{{name: "stitch-skills-" + sha40 + "/plugins/stitch-build/skills/ui-testing/SKILL.md", body: md}})
	var asked []string
	old := discoverArchive
	discoverArchive = func(_ context.Context, u string) (io.ReadCloser, error) {
		asked = append(asked, u)
		return io.NopCloser(bytes.NewReader(arc)), nil
	}
	t.Cleanup(func() { discoverArchive = old })

	d := discJSON(t)
	found := false
	for _, r := range d.Recommendations {
		found = found || r.ID == "skill:google-labs-code/stitch-skills/ui-testing"
	}
	if !found || len(asked) != 1 || asked[0] != archiveURL {
		t.Fatalf("recommended=%v archives=%v", found, asked)
	}
}

// Only candidates whose name or id has a toolchain or pack term are audited: design-md matches
// none, so discover says so in one line, counts it and downloads no archive.
func TestDiscoverSkillsLine(t *testing.T) {
	repo, _ := discSetup(t, &cliSrc{pages: map[string]string{
		"https://www.skills.sh/official":                 `<a href="/google-labs-code">g</a>`,
		"https://www.skills.sh/api/search?q=go":          `{"skills":[{"id":"google-labs-code/stitch-skills/design-md","source":"google-labs-code/stitch-skills","skillId":"design-md","name":"design-md","installs":50}]}`,
		"https://www.skills.sh/api/search?q=golang":      `{"skills":[]}`,
		"https://www.skills.sh/api/search?q=code+review": `{"skills":[]}`,
	}})
	if err := os.WriteFile(filepath.Join(repo, "go.mod"), []byte("module x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var asked []string
	old := discoverArchive
	discoverArchive = func(_ context.Context, u string) (io.ReadCloser, error) {
		asked = append(asked, u)
		return nil, errors.New("HTTP 404")
	}
	t.Cleanup(func() { discoverArchive = old })

	const want = "skills: none suggested; not relevant to this repo (go, golang): 1; not found in their repo or not fetched: 0; failed the audit: 0"
	c, out, e := run(t, nil, "discover")
	if c != 0 || !strings.Contains(out, want+"\n") {
		t.Fatalf("%d %s %s", c, out, e)
	}
	c, out, e = run(t, nil, "discover", "--json")
	if c != 0 || !strings.Contains(out, `"skills_irrelevant":1`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if len(asked) != 0 {
		t.Fatalf("archive requests: %v", asked)
	}
}

func TestInterviewDoneNextDiscover(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("interview", sdlcInterview())
	c, out, e := run(t, nil, "interview", "start")
	if c != 0 {
		t.Fatal(e)
	}
	ans := map[string]string{"packs": "sdlc", "goals": "ship", "constraints": "none", "never": "x", "metrics": "m", "amb.metrics": "m",
		"cadence": "on request", "harness": "", "sdlc.repo": "", "sdlc.merge": "REVIEWED"}
	for i := 0; i < 30; i++ {
		o := ivNext(t, out)
		if o.Done {
			break
		}
		a := ans[o.Question.ID]
		if c, out, e = run(t, nil, "interview", "answer", o.Question.ID, a); c != 0 {
			t.Fatal(e)
		}
	}
	_ = os.WriteFile("wf.yaml", []byte("id: a\nname: A\ntrigger: on request\ndone_when: done\nsteps:\n  - do: x\n"), 0o644)
	if c, _, e = run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 {
		t.Fatal(e)
	}
	finishWorkflows(t, "a")
	c, out, e = run(t, nil, "interview", "done")
	if c != 0 || !strings.Contains(out, `"next":"efk discover"`) || !strings.Contains(out, `"planning":{"skill":"efk-plan","gaps":["constraints"]}`) {
		t.Fatal(c, out, e)
	}
}

type discRec struct {
	ID, Kind, Name, Source, Why, Decision, Ask, Decline string
	Install                                             *string
}

type discOut struct {
	Recommendations []discRec `json:"recommendations"`
	Undecided       []string  `json:"undecided"`
	Next            string    `json:"next"`
}

func discJSON(t *testing.T, args ...string) discOut {
	t.Helper()
	c, out, e := run(t, nil, append([]string{"discover", "--json"}, args...)...)
	if c != 0 {
		t.Fatal(e)
	}
	var d discOut
	if err := json.Unmarshal([]byte(out), &d); err != nil {
		t.Fatal(err, out)
	}
	return d
}

// The human has not seen the recommendations: discover marks each undecided, carries the question
// for the human and both answers' commands, and tells the operator to ask before efk init.
func TestDiscoverAsksHumanPerRecommendation(t *testing.T) {
	discSetup(t, &cliSrc{fail: true})
	d := discJSON(t)
	if len(d.Recommendations) == 0 {
		t.Fatal("no recommendations")
	}
	var ids []string
	for _, r := range d.Recommendations {
		ids = append(ids, r.ID)
		if r.Decision != "undecided" || r.Install == nil || r.Decline != "efk kit decline "+r.ID ||
			!strings.Contains(r.Ask, r.Why) || !strings.Contains(r.Ask, r.Source) || !strings.HasSuffix(r.Ask, "Accept or decline?") {
			t.Fatalf("%+v", r)
		}
	}
	if strings.Join(d.Undecided, ",") != strings.Join(ids, ",") {
		t.Fatalf("undecided %v, want %v", d.Undecided, ids)
	}
	if !strings.HasPrefix(d.Next, "ask the human") || !strings.HasSuffix(d.Next, "then: efk init --from-intent .factory/intent.yaml") {
		t.Fatal(d.Next)
	}
}

// discover reports the planning hint: built-in efk-plan plus the intent fields left empty.
func TestDiscoverPlanningHint(t *testing.T) {
	discSetup(t, &cliSrc{fail: true})
	c, out, e := run(t, nil, "discover", "--json")
	if c != 0 || !strings.Contains(out, `"planning":{"skill":"efk-plan","gaps":["constraints","never_without_me","success_metrics","cadence"]}`) {
		t.Fatal(c, out, e)
	}
	c, out, e = run(t, nil, "discover")
	if c != 0 || !strings.Contains(out, "\nplanning: efk-plan; intent gaps: constraints, never_without_me, success_metrics, cadence\n") {
		t.Fatal(c, out, e)
	}
	_ = os.WriteFile(".factory/intent.yaml", []byte(discIntent+"constraints: [c]\nnever_without_me: [n]\nsuccess_metrics: [m]\ncadence: daily\n"), 0o644)
	if c, out, e = run(t, nil, "discover"); c != 0 || !strings.Contains(out, "planning: efk-plan; intent complete\n") {
		t.Fatal(c, out, e)
	}
}

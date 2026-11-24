package ciworkflow

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// fallbackLabel is the custom label of the owner's self-hosted runner (docs/ci.md).
const fallbackLabel = "efk-ms-a2"

// onFallback is the condition every gate step of the ci job carries.
const onFallback = "${{ steps.route.outputs.fallback == 'true' }}"

type step struct {
	ID   string            `yaml:"id"`
	Name string            `yaml:"name"`
	If   string            `yaml:"if"`
	Uses string            `yaml:"uses"`
	Run  string            `yaml:"run"`
	With map[string]string `yaml:"with"`
}

type job struct {
	Name    string            `yaml:"name"`
	RunsOn  any               `yaml:"runs-on"`
	Needs   any               `yaml:"needs"`
	If      string            `yaml:"if"`
	Outputs map[string]string `yaml:"outputs"`
	Steps   []step            `yaml:"steps"`
}

func jobs(t *testing.T) map[string]job {
	t.Helper()
	b, err := os.ReadFile("../../.github/workflows/ci.yml")
	if err != nil {
		t.Fatal(err)
	}
	var w struct {
		Jobs map[string]job `yaml:"jobs"`
	}
	if err := yaml.Unmarshal(b, &w); err != nil {
		t.Fatal(err)
	}
	return w.Jobs
}

func TestJobsAndCheckNames(t *testing.T) {
	js := jobs(t)
	ids := make([]string, 0, len(js))
	for id := range js {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	if want := []string{"ci", "github"}; !reflect.DeepEqual(ids, want) {
		t.Fatalf("job ids = %v, want %v", ids, want)
	}
	// EFK (sdlc.check_fallbacks {ci-github: ci}) and the README badge match these names exactly.
	for id, name := range map[string]string{"github": "ci-github", "ci": "ci"} {
		if got := js[id].Name; got != name {
			t.Errorf("jobs.%s.name = %q, want %q", id, got, name)
		}
	}
}

func TestHostedJobRecordsThatItStarted(t *testing.T) {
	g := jobs(t)["github"]
	if g.RunsOn != "ubuntu-latest" {
		t.Errorf("jobs.github.runs-on = %v, want ubuntu-latest", g.RunsOn)
	}
	if len(g.Steps) == 0 || g.Steps[0].ID != "started" ||
		g.Steps[0].Run != `echo "started=true" >> "$GITHUB_OUTPUT"` {
		t.Fatalf("jobs.github.steps[0] must be id: started writing started=true to $GITHUB_OUTPUT, got %+v", g.Steps)
	}
	if got, want := g.Outputs["started"], "${{ steps.started.outputs.started }}"; got != want {
		t.Errorf("jobs.github.outputs.started = %q, want %q", got, want)
	}
}

func TestCiJobWiring(t *testing.T) {
	c := jobs(t)["ci"]
	if c.Needs != "github" {
		t.Errorf("jobs.ci.needs = %v, want github", c.Needs)
	}
	// always(): a skipped ci would read as green to EFK; a cancelled run must end red.
	if c.If != "${{ always() }}" {
		t.Errorf("jobs.ci.if = %q, want ${{ always() }}", c.If)
	}
	want := "${{ needs.github.outputs.started == 'true' && 'ubuntu-latest' || '" + fallbackLabel + "' }}"
	if c.RunsOn != want {
		t.Errorf("jobs.ci.runs-on = %v, want %q", c.RunsOn, want)
	}
	if len(c.Steps) == 0 || c.Steps[0].ID != "route" || c.Steps[0].If != "" {
		t.Fatalf("jobs.ci.steps[0] must be the unconditional id: route step, got %+v", c.Steps)
	}
}

func TestFallbackRunsTheSameGatesAsHosted(t *testing.T) {
	js := jobs(t)
	hosted, fb := js["github"].Steps, js["ci"].Steps
	if len(hosted) > 0 {
		hosted = hosted[1:] // drop the started marker
	}
	if len(fb) > 0 {
		fb = append([]step(nil), fb[1:]...) // drop the route step
	}
	for i := range fb {
		if fb[i].If != onFallback {
			t.Errorf("jobs.ci.steps[%d].if = %q, want %q", i+1, fb[i].If, onFallback)
		}
		fb[i].If = ""
	}
	if !reflect.DeepEqual(hosted, fb) {
		t.Fatalf("jobs.ci gate steps must equal jobs.github steps minus the started marker\nhosted:   %+v\nfallback: %+v", hosted, fb)
	}
	var runs []string
	for _, s := range fb {
		runs = append(runs, s.Run)
	}
	all := strings.Join(runs, "\n")
	for _, gate := range []string{"make lint test build docs-check", "make e2e"} {
		if !strings.Contains(all, gate) {
			t.Errorf("gates do not run %q", gate)
		}
	}
}

// TestRouteTruthTable runs the route step's shell for each (started, result) pair GitHub can
// produce and checks the exit code (red/green) and whether the fallback gates run.
func TestRouteTruthTable(t *testing.T) {
	steps := jobs(t)["ci"].Steps
	if len(steps) == 0 {
		t.Fatal("jobs.ci has no steps")
	}
	cases := []struct {
		started, result string
		ok, fallback    bool
	}{
		{"true", "success", true, false},  // hosted ran and passed
		{"", "failure", true, true},       // hosted never started: run gates here
		{"true", "failure", false, false}, // hosted ran and failed: no fallback
		{"true", "cancelled", false, false},
		{"", "cancelled", false, false}, // run cancelled before hosted started
		{"", "skipped", false, false},
		{"", "success", false, false}, // impossible; fail closed
	}
	for _, tc := range cases {
		script := strings.NewReplacer(
			"${{ needs.github.outputs.started }}", tc.started,
			"${{ needs.github.result }}", tc.result,
		).Replace(steps[0].Run)
		if strings.Contains(script, "${{") {
			t.Fatalf("unexpected expression left in route step: %q", script)
		}
		out := filepath.Join(t.TempDir(), "out")
		if err := os.WriteFile(out, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("sh", "-c", script)
		cmd.Env = append(os.Environ(), "GITHUB_OUTPUT="+out)
		err := cmd.Run()
		b, _ := os.ReadFile(out)
		fallback := strings.Contains(string(b), "fallback=true")
		if (err == nil) != tc.ok || fallback != tc.fallback {
			t.Errorf("started=%q result=%s: ok=%v fallback=%v, want ok=%v fallback=%v",
				tc.started, tc.result, err == nil, fallback, tc.ok, tc.fallback)
		}
	}
}

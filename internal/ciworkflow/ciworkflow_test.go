package ciworkflow

import (
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// workflowsDir is .github/workflows relative to this package.
const workflowsDir = "../../.github/workflows"

// hostedRunner matches a GitHub-hosted runner label written as a literal string (ubuntu-latest,
// ubuntu-24.04, macos-15, ubuntu-24.04-arm, ...). An expression (`${{ ... }}`), a list, or a custom
// label such as `ubuntu-mybox` could select a self-hosted runner, so none is allowed.
var hostedRunner = regexp.MustCompile(`^(ubuntu|macos|windows)-(latest|[0-9]+(\.[0-9]+)?)(-arm)?$`)

// pinnedAction is a third-party action pinned to a full commit SHA.
var pinnedAction = regexp.MustCompile(`^[\w.-]+/[\w./-]+@[0-9a-f]{40}$`)

type workflow struct {
	path string
	raw  string
	doc  map[string]any
}

func workflows(t *testing.T) []workflow {
	t.Helper()
	var paths []string
	for _, pat := range []string{"*.yml", "*.yaml"} {
		m, err := filepath.Glob(filepath.Join(workflowsDir, pat))
		if err != nil {
			t.Fatal(err)
		}
		paths = append(paths, m...)
	}
	if len(paths) == 0 {
		t.Fatalf("no workflow files in %s", workflowsDir)
	}
	sort.Strings(paths)
	out := make([]workflow, 0, len(paths))
	for _, p := range paths {
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		if err := yaml.Unmarshal(b, &doc); err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		out = append(out, workflow{path: p, raw: string(b), doc: doc})
	}
	return out
}

func jobsOf(t *testing.T, w workflow) map[string]map[string]any {
	t.Helper()
	js, ok := w.doc["jobs"].(map[string]any)
	if !ok || len(js) == 0 {
		t.Fatalf("%s: no jobs", w.path)
	}
	out := map[string]map[string]any{}
	for id, j := range js {
		m, ok := j.(map[string]any)
		if !ok {
			t.Fatalf("%s: jobs.%s is not a mapping", w.path, id)
		}
		out[id] = m
	}
	return out
}

func stepsOf(t *testing.T, path, id string, j map[string]any) []map[string]any {
	t.Helper()
	ss, _ := j["steps"].([]any)
	out := make([]map[string]any, 0, len(ss))
	for i, s := range ss {
		m, ok := s.(map[string]any)
		if !ok {
			t.Fatalf("%s: jobs.%s.steps[%d] is not a mapping", path, id, i)
		}
		out = append(out, m)
	}
	return out
}

func ciWorkflow(t *testing.T) workflow {
	t.Helper()
	for _, w := range workflows(t) {
		if filepath.Base(w.path) == "ci.yml" {
			return w
		}
	}
	t.Fatal("ci.yml not found")
	return workflow{}
}

// TestOneHostedJobNamedCi: the main ruleset requires the check `ci`, so the job keeps that name.
func TestOneHostedJobNamedCi(t *testing.T) {
	w := ciWorkflow(t)
	js := jobsOf(t, w)
	ids := make([]string, 0, len(js))
	for id := range js {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	if want := []string{"ci"}; !reflect.DeepEqual(ids, want) {
		t.Fatalf("job ids = %v, want %v", ids, want)
	}
	if got := js["ci"]["name"]; got != "ci" {
		t.Errorf("jobs.ci.name = %v, want ci (the required status check)", got)
	}
	if got := js["ci"]["runs-on"]; got != "ubuntu-latest" {
		t.Errorf("jobs.ci.runs-on = %v, want ubuntu-latest", got)
	}
}

// TestNoSelfHostedRunners: the repository is public. A pull request from a fork runs the workflow
// file from its own head, so any self-hosted runner registered here would run a stranger's code.
// Every job in every workflow must name a GitHub-hosted label as a literal string.
func TestNoSelfHostedRunners(t *testing.T) {
	for _, w := range workflows(t) {
		if strings.Contains(strings.ToLower(w.raw), "self-hosted") {
			t.Errorf("%s mentions self-hosted", w.path)
		}
		for id, j := range jobsOf(t, w) {
			label, ok := j["runs-on"].(string)
			if !ok || !hostedRunner.MatchString(label) {
				t.Errorf("%s: jobs.%s.runs-on = %v, want a literal GitHub-hosted label (ubuntu-*, macos-*, windows-*)", w.path, id, j["runs-on"])
			}
		}
	}
}

// TestNoPrivilegedForkTriggers: pull_request_target and workflow_run run with write tokens and
// secrets in the context of the base repository; combined with a checkout of fork code they hand
// that code the keys.
func TestNoPrivilegedForkTriggers(t *testing.T) {
	for _, w := range workflows(t) {
		on := w.doc["on"]
		var names []string
		switch v := on.(type) {
		case string:
			names = []string{v}
		case []any:
			for _, e := range v {
				if s, ok := e.(string); ok {
					names = append(names, s)
				}
			}
		case map[string]any:
			for k := range v {
				names = append(names, k)
			}
		default:
			t.Fatalf("%s: unexpected on: %T", w.path, on)
		}
		for _, n := range names {
			if n == "pull_request_target" || n == "workflow_run" {
				t.Errorf("%s: trigger %s is not allowed in a public repository", w.path, n)
			}
		}
	}
}

// TestReadOnlyToken: the workflow token can read the repository and nothing else, and no job widens it.
func TestReadOnlyToken(t *testing.T) {
	for _, w := range workflows(t) {
		p, _ := w.doc["permissions"].(map[string]any)
		if !reflect.DeepEqual(p, map[string]any{"contents": "read"}) {
			t.Errorf("%s: permissions = %v, want {contents: read}", w.path, w.doc["permissions"])
		}
		for id, j := range jobsOf(t, w) {
			if _, ok := j["permissions"]; ok {
				t.Errorf("%s: jobs.%s sets permissions", w.path, id)
			}
		}
	}
}

// TestActionsPinnedBySHA: a moved tag cannot change what runs.
func TestActionsPinnedBySHA(t *testing.T) {
	for _, w := range workflows(t) {
		for id, j := range jobsOf(t, w) {
			for i, s := range stepsOf(t, w.path, id, j) {
				u, ok := s["uses"].(string)
				if ok && !pinnedAction.MatchString(u) {
					t.Errorf("%s: jobs.%s.steps[%d].uses = %q, want owner/repo@<40-hex sha>", w.path, id, i, u)
				}
			}
		}
	}
}

// TestGatesRun: CI runs the same gates CONTRIBUTING.md asks of every PR.
func TestGatesRun(t *testing.T) {
	w := ciWorkflow(t)
	var runs []string
	for _, s := range stepsOf(t, w.path, "ci", jobsOf(t, w)["ci"]) {
		if r, ok := s["run"].(string); ok {
			runs = append(runs, r)
		}
	}
	all := strings.Join(runs, "\n")
	for _, gate := range []string{"make lint test build docs-check", "make e2e"} {
		if !strings.Contains(all, gate) {
			t.Errorf("ci does not run %q", gate)
		}
	}
}

// TestNoFailureIsIgnored: continue-on-error on a job or step would turn a red gate green, and
// every job needs a timeout so a hung gate ends red.
func TestNoFailureIsIgnored(t *testing.T) {
	for _, w := range workflows(t) {
		for id, j := range jobsOf(t, w) {
			if _, ok := j["continue-on-error"]; ok {
				t.Errorf("%s: jobs.%s sets continue-on-error", w.path, id)
			}
			if n, ok := j["timeout-minutes"].(int); !ok || n <= 0 {
				t.Errorf("%s: jobs.%s.timeout-minutes = %v, want a positive number", w.path, id, j["timeout-minutes"])
			}
			for i, s := range stepsOf(t, w.path, id, j) {
				if _, ok := s["continue-on-error"]; ok {
					t.Errorf("%s: jobs.%s.steps[%d] sets continue-on-error", w.path, id, i)
				}
			}
		}
	}
}

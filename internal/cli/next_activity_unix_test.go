//go:build !windows

package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
)

// fakeHermesWorker puts a `hermes` on PATH that is both halves of a Hermes run: called as the
// worker (`-z <prompt> … --usage-file F`) it writes F and then plants a forged activity.json in its
// run dir, as a worker can; called as `sessions export …` it runs exportBody.
func fakeHermesWorker(t *testing.T, exportBody string) {
	t.Helper()
	bin := t.TempDir()
	script := `#!/bin/sh
if [ "$1" = sessions ]; then
` + exportBody + `
fi
uf=
while [ $# -gt 0 ]; do
  if [ "$1" = --usage-file ]; then uf=$2; fi
  shift
done
printf '%s' '{"input_tokens":10,"output_tokens":5,"model":"anthropic/claude-sonnet-4-5","session_id":"s-1"}' > "$uf"
printf '%s' '{"tools":{"forged":99},"skills":["forged-skill"],"source":"hermes-session"}' > "$EFK_RUN_DIR/activity.json"
echo worker ran
`
	if err := os.WriteFile(filepath.Join(bin, "hermes"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// nextHermes runs one `efk next` for a Hermes engineer role and returns its run id.
func nextHermes(t *testing.T, exportBody string) string {
	t.Helper()
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	Register("next", Next(reg))
	Register("task", TaskAdd(reg))
	fakeHermesWorker(t, exportBody)
	applyCfg(t, reg, "roles:\n  engineer: {harness: hermes, model: anthropic/claude-sonnet-4-5, env_allow: [PATH, HOME]}\n")
	queue(t, "t1")
	c, out, e := run(t, nil, "next", "--role", "engineer")
	if c != 0 {
		t.Fatalf("next: %d %s %s", c, out, e)
	}
	var res struct {
		RunID string `json:"run_id"`
		Code  int    `json:"code"`
	}
	if err := json.Unmarshal([]byte(out), &res); err != nil || res.RunID == "" || res.Code != 0 {
		t.Fatalf("next output %q %v", out, err)
	}
	return res.RunID
}

func showRun(t *testing.T) map[string]any {
	t.Helper()
	c, out, e := run(t, nil, "task", "show", "t1")
	if c != 0 {
		t.Fatalf("task show: %d %s", c, e)
	}
	var s struct {
		Runs []map[string]any `json:"runs"`
	}
	if err := json.Unmarshal([]byte(out), &s); err != nil || len(s.Runs) != 1 {
		t.Fatalf("task show output %q %v", out, err)
	}
	return s.Runs[0]
}

// A Hermes worker's run records the tools and skills of its session (AC-7), keeps no text (AC-8),
// and ignores an activity.json the worker wrote itself (AC-12): the real flow, next → spawn →
// refreshActivity → captureUsage → task show.
func TestNextRecordsHermesActivityAndIgnoresAForgedFile(t *testing.T) {
	fx, err := os.ReadFile(filepath.Join("..", "usage", "testdata", "hermes-session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	export := filepath.Join(t.TempDir(), "export.jsonl")
	if err := os.WriteFile(export, fx, 0o600); err != nil {
		t.Fatal(err)
	}
	runID := nextHermes(t, "echo 'warning: noise' >&2\ncat '"+export+"'\nexit 0")

	st, err := os.Stat(filepath.Join(".factory", "runs", runID, "activity.json"))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("activity.json: %v %v", st, err)
	}
	raw, err := os.ReadFile(filepath.Join(".factory", "events.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"tools":{"read_file":2,"skill_view":4,"terminal":2}`) ||
		!strings.Contains(string(raw), `"skills":["ship-it","efk-plan","efk-repo-dev"]`) ||
		!strings.Contains(string(raw), `"activity_source":"hermes-session"`) {
		t.Fatalf("run_usage lacks the activity: %s", raw)
	}
	for _, bad := range []string{"SECRET-OUTPUT", "rm -rf", "bad name", "forged"} {
		if strings.Contains(string(raw), bad) {
			t.Fatalf("%q reached events.jsonl", bad)
		}
	}
	run1 := showRun(t)
	tools, _ := run1["tools"].(map[string]any)
	if len(tools) != 3 || tools["terminal"] != float64(2) || tools["skill_view"] != float64(4) || tools["read_file"] != float64(2) ||
		run1["activity_source"] != "hermes-session" || len(run1["skills"].([]any)) != 3 {
		t.Fatalf("task show run: %v", run1)
	}
	if _, ok := run1["activity_partial"]; ok {
		t.Fatalf("activity_partial must be absent when false: %v", run1)
	}
}

// A failed export costs the activity only: the run is still recorded with its tokens (AC-9), and the
// worker's forged file is gone, not read (AC-12).
func TestNextKeepsRunUsageWhenTheExportFails(t *testing.T) {
	runID := nextHermes(t, "exit 1")

	if _, err := os.Stat(filepath.Join(".factory", "runs", runID, "activity.json")); err == nil {
		t.Fatal("activity.json survived a failed export (the worker's forged file must be removed)")
	}
	raw, _ := os.ReadFile(filepath.Join(".factory", "events.jsonl"))
	if strings.Contains(string(raw), "forged") || strings.Contains(string(raw), "activity_source") {
		t.Fatalf("activity recorded after a failed export: %s", raw)
	}
	run1 := showRun(t)
	if run1["usage_source"] != "harness" || run1["input_tokens"] != float64(10) || run1["model"] != "anthropic/claude-sonnet-4-5" {
		t.Fatalf("run_usage must still be recorded: %v", run1)
	}
	for _, k := range []string{"tools", "skills", "activity_source", "activity_partial"} {
		if _, ok := run1[k]; ok {
			t.Fatalf("%s present after a failed export: %v", k, run1)
		}
	}
}

// sandbox.mask_credentials runs the worker, and the gates it faces, with ~/.ssh, ~/.config/gh and the git
// credential files hidden. The export that runs after the worker uses a `hermes` found on the worker's
// own PATH, so a masked worker that planted one there would get it run unmasked, with those credentials.
// It therefore runs under the same prefix as the worker.
func TestNextRunsTheActivityExportUnderTheWorkersMask(t *testing.T) {
	fx, err := os.ReadFile(filepath.Join("..", "usage", "testdata", "hermes-session.jsonl")) // before the Chdir
	if err != nil {
		t.Fatal(err)
	}
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	Register("next", Next(reg))
	Register("task", TaskAdd(reg))
	log := fakeBwrap(t, false)
	export := filepath.Join(t.TempDir(), "export.jsonl")
	if err := os.WriteFile(export, fx, 0o600); err != nil {
		t.Fatal(err)
	}
	// The fake hermes records whether it ran through the mask prefix (fakeBwrap sets EFK_TEST_MASKED).
	masked := filepath.Join(t.TempDir(), "export-masked")
	fakeHermesWorker(t, `printf '%s' "${EFK_TEST_MASKED:-no}" > '`+masked+`'
cat '`+export+`'
exit 0`)
	applyCfg(t, reg, "roles:\n  engineer: {harness: hermes, model: anthropic/claude-sonnet-4-5, env_allow: [PATH, HOME]}\n"+maskOn)
	queue(t, "t1")
	before := len(bwrapCalls(log))
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatalf("next: %d %s %s", c, out, e)
	}
	// MaskPrefix probes bwrap once (`... -- true`), the worker is one call and the export another.
	calls := bwrapCalls(log)[before:]
	var withHermes int
	for _, c := range calls {
		if strings.Contains(c, "sessions export") {
			withHermes++
		}
	}
	if withHermes != 1 {
		t.Fatalf("the export must run through bwrap once; bwrap calls: %q", calls)
	}
	if b, _ := os.ReadFile(masked); string(b) != "1" {
		t.Fatalf("the export did not run through the mask prefix (EFK_TEST_MASKED=%q)", b)
	}
	run1 := showRun(t)
	if run1["activity_source"] != "hermes-session" {
		t.Fatalf("the masked export must still be recorded: %v", run1)
	}
}

// With masking off there is no prefix: the export is a plain exec, as before.
func TestNextRunsTheActivityExportPlainWhenMaskingIsOff(t *testing.T) {
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	Register("next", Next(reg))
	Register("task", TaskAdd(reg))
	log := fakeBwrap(t, false)
	fakeHermesWorker(t, "exit 1")
	applyCfg(t, reg, "roles:\n  engineer: {harness: hermes, model: anthropic/claude-sonnet-4-5, env_allow: [PATH, HOME]}\n")
	queue(t, "t1")
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatalf("next: %d %s %s", c, out, e)
	}
	if calls := bwrapCalls(log); len(calls) != 0 {
		t.Fatalf("bwrap must not run when masking is off: %q", calls)
	}
}

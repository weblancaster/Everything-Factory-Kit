//go:build unix

package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
)

// A workflow with no gap questions (inputs, outputs, who, checked_by, ships_to, example set; step 1
// is the human's, so no schedule question), so --run needs no other answer.
const gapFreeWorkflow = "id: ship-pr\nname: Ship a PR\ntrigger: on request\ndone_when: PR merged\nchecked_by: me\nships_to: main\nexamples: [fixed a typo]\nsteps:\n  - do: approve merge\n    human_decides: true\n    inputs: [PR]\n    outputs: [merged PR]\n"

// clarifyRunSetup starts an interview whose harness answer is hermes, records gapFreeWorkflow, and
// puts a fake `hermes` running script first on PATH. Returns the run dir.
func clarifyRunSetup(t *testing.T, script string) string {
	t.Helper()
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	Register("interview", sdlcInterview())
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "hermes"), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+"/usr/bin"+string(os.PathListSeparator)+"/bin")
	for _, args := range [][]string{{"interview", "start"}, {"interview", "answer", "harness", "hermes"}} {
		if c, _, e := run(t, nil, args...); c != 0 {
			t.Fatal(args, e)
		}
	}
	if err := os.WriteFile("wf.yaml", []byte(gapFreeWorkflow), 0o644); err != nil {
		t.Fatal(err)
	}
	if c, _, e := run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--prompt"); c != 0 {
		t.Fatal("fixture must have no open gap", e)
	}
	d, err := filepath.Abs(filepath.Join(".factory", "interview", "clarify", "ship-pr"))
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// ivState reads .factory/interview/state.json.
func ivState(t *testing.T) interview.State {
	t.Helper()
	var s interview.State
	if err := json.Unmarshal(must(os.ReadFile(filepath.Join(".factory", "interview", "state.json"))), &s); err != nil {
		t.Fatal(err)
	}
	return s
}

// stillUnprobed fails if the workflow was marked as having had its follow-up pass
// (state.json "probed" is omitempty and only --run/clarify ingest set it).
func stillUnprobed(t *testing.T) {
	t.Helper()
	if st := string(must(os.ReadFile(filepath.Join(".factory", "interview", "state.json")))); strings.Contains(st, `"probed"`) {
		t.Fatal("a failed run must not count as the follow-up pass", st)
	}
}

func TestClarifyRunIngestsTheAgentsQuestions(t *testing.T) {
	t.Setenv("EFK_CLARIFY_SECRET", "x")
	dir := clarifyRunSetup(t, `printf '%s\n' "$@" > args.txt; env > env.txt; printf '%s' '{"questions":[{"text":"What if CI is red?","why":"failure"}]}' > result.json`)
	c, out, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--run")
	if c != 0 || !strings.Contains(out, `"added":1`) || !strings.Contains(out, `"harness":"hermes"`) || !strings.Contains(out, `"workflow":"ship-pr"`) {
		t.Fatal(out, e)
	}
	args := strings.Split(string(must(os.ReadFile(filepath.Join(dir, "args.txt")))), "\n")
	if args[0] != "-z" || !strings.Contains(args[1], filepath.Join(dir, "capsule.md")) {
		t.Fatalf("argv: %q", args)
	}
	if env := string(must(os.ReadFile(filepath.Join(dir, "env.txt")))); strings.Contains(env, "EFK_CLARIFY_SECRET") || !strings.Contains(env, "PATH=") || !strings.Contains(env, "HOME=") || !strings.Contains(env, "GH_CONFIG_DIR=") {
		t.Fatalf("env not limited to PATH/HOME: %s", env)
	}
	capsule := string(must(os.ReadFile(filepath.Join(dir, "capsule.md"))))
	if !strings.Contains(capsule, "ONE of their workflows") || !strings.Contains(capsule, filepath.Join(dir, "result.json")) {
		t.Fatal(capsule)
	}
	if c, _, e := run(t, nil, "interview", "answer", "wf.ship-pr.ask.1", "fix it first"); c != 0 {
		t.Fatal("the follow-up question must be in the interview", e)
	}
}

func TestClarifyRunFailures(t *testing.T) {
	cases := []struct{ name, script, code, msg string }{
		{"exit code", "exit 3", "INTERVIEW_CLARIFY_RUN_FAILED", "exited 3"},
		{"no result", "exit 0", "INTERVIEW_CLARIFY_RUN_FAILED", "without writing"},
		{"bad reply", `printf '%s' '{"answers":{}}' > result.json`, "INTERVIEW_CLARIFY_INVALID", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clarifyRunSetup(t, tc.script)
			c, _, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--run")
			if c == 0 || !strings.Contains(e, tc.code) || !strings.Contains(e, tc.msg) {
				t.Fatal(e)
			}
			stillUnprobed(t)
		})
	}
}

func TestClarifyRunTimeout(t *testing.T) {
	old := clarifyRunTimeout
	clarifyRunTimeout = 200 * time.Millisecond
	t.Cleanup(func() { clarifyRunTimeout = old })
	clarifyRunSetup(t, "exec /bin/sleep 5")
	if c, _, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--run"); c == 0 || !strings.Contains(e, "INTERVIEW_CLARIFY_TIMEOUT") {
		t.Fatal(e)
	}
	stillUnprobed(t)
}

func TestClarifyRunNeedsAHarness(t *testing.T) {
	clarifyRunSetup(t, "exit 0")
	t.Setenv("PATH", t.TempDir())
	if c, _, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--run"); c == 0 || !strings.Contains(e, "INTERVIEW_NO_HARNESS") {
		t.Fatal(e)
	}
	stillUnprobed(t)
}

func TestClarifyRunIntentPass(t *testing.T) {
	clarifyRunSetup(t, `printf '%s' '{"questions":[{"text":"Which channels count as social?","why":"scope"}]}' > result.json`)
	if _, out, _ := run(t, nil, "interview", "show"); strings.Contains(out, `"intent_probed"`) {
		t.Fatal("fresh interview must not be intent-probed", out)
	}
	c, out, e := run(t, nil, "interview", "clarify", "--run")
	if c != 0 || !strings.Contains(out, `"added":1`) || !strings.Contains(out, `"harness":"hermes"`) || strings.Contains(out, `"workflow"`) {
		t.Fatal(out, e)
	}
	if !strings.Contains(string(must(os.ReadFile(filepath.Join(".factory", "interview", "clarify", "_intent", "capsule.md")))), "You are the planner") {
		t.Fatal("intent capsule must carry the intent prompt")
	}
	if st := ivState(t); !st.IntentProbed || len(st.Extra) != 1 || st.Extra[0].ID != "llm.1" {
		t.Fatalf("%+v", st)
	}
	if c, _, e := run(t, nil, "interview", "answer", "llm.1", "Instagram and LinkedIn"); c != 0 {
		t.Fatal("the intent follow-up question must be in the interview", e)
	}
}

func TestClarifyRunIntentFailureMarksNothing(t *testing.T) {
	clarifyRunSetup(t, "exit 2")
	if c, _, e := run(t, nil, "interview", "clarify", "--run"); c == 0 || !strings.Contains(e, "INTERVIEW_CLARIFY_RUN_FAILED") {
		t.Fatal(e)
	}
	if st := ivState(t); st.IntentProbed {
		t.Fatal("a failed run must not complete the intent pass")
	}
	withStdin(t, `{"questions":[]}`)
	if c, _, e := run(t, nil, "interview", "clarify", "-"); c != 0 {
		t.Fatal(e)
	}
	if st := ivState(t); !st.IntentProbed {
		t.Fatal("an ingested empty reply completes the optional pass")
	}
}

func TestClarifyRunIsExclusive(t *testing.T) {
	clarifyRunSetup(t, `printf '%s' '{"questions":[]}' > result.json`)
	held, err := lock.Acquire(context.Background(), filepath.Join(".factory", "interview", "clarify.lock"))
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"interview", "clarify", "--workflow", "ship-pr", "--run"}, {"interview", "clarify", "--run"}} {
		if c, _, e := run(t, nil, args...); c == 0 || !strings.Contains(e, "INTERVIEW_CLARIFY_BUSY") {
			t.Fatal(args, e)
		}
	}
	stillUnprobed(t)
	_ = held.Release()
	if c, out, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--run"); c != 0 || !strings.Contains(out, `"added":0`) {
		t.Fatal("the lock must be free after the holder releases it", out, e)
	}
}

func TestClarifyRunReleasesTheLockAfterAFailure(t *testing.T) {
	clarifyRunSetup(t, "exit 4")
	for i := 0; i < 2; i++ {
		if c, _, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--run"); c == 0 || !strings.Contains(e, "INTERVIEW_CLARIFY_RUN_FAILED") {
			t.Fatal(i, e)
		}
	}
}

// The agent owns its run dir, so it can leave anything at result.json. A FIFO there once made --run
// block for good while still holding clarify.lock (review r1 of PR #537); a link would send efk's read
// to any file the user can read. Each of these must fail the run (no hang, nothing ingested) and leave
// the lock free, which the second run proves: it fails the same way instead of INTERVIEW_CLARIFY_BUSY.
func TestClarifyRunRefusesAResultThatIsNotAPlainFile(t *testing.T) {
	// A valid reply: if efk followed the link, its question would be ingested.
	decoy := filepath.Join(t.TempDir(), "reply.json")
	if err := os.WriteFile(decoy, []byte(`{"questions":[{"text":"Did efk follow the link?","why":"test"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, script string }{
		{"fifo", "mkfifo result.json"},
		{"symlink to a valid reply", "ln -s '" + decoy + "' result.json"},
		{"directory", "mkdir result.json"},
		{"one byte over 1 MiB", "head -c 1048577 /dev/zero > result.json"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clarifyRunSetup(t, tc.script)
			for attempt := 1; attempt <= 2; attempt++ {
				within(t, "clarify --run", func() {
					c, _, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--run")
					if c == 0 || !strings.Contains(e, "INTERVIEW_CLARIFY_RUN_FAILED") || !strings.Contains(e, "unreadable") {
						t.Errorf("run %d: exit %d: %s", attempt, c, e)
					}
				})
				stillUnprobed(t)
			}
		})
	}
}

// The 1 MiB cap refuses only more: a valid reply of exactly 1 MiB (16 bytes of JSON, then spaces) is read.
func TestClarifyRunReadsAReplyOfExactlyOneMiB(t *testing.T) {
	clarifyRunSetup(t, `printf '%s' '{"questions":[]}' > result.json; head -c 1048560 /dev/zero | tr '\0' ' ' >> result.json`)
	if c, out, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--run"); c != 0 || !strings.Contains(out, `"added":0`) {
		t.Fatal(out, e)
	}
}

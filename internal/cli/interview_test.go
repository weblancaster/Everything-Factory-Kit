package cli

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

type ivOut struct {
	Done     bool
	Question *interview.Question
}

func ivNext(t *testing.T, out string) ivOut {
	t.Helper()
	var o ivOut
	if err := json.Unmarshal([]byte(out), &o); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	return o
}

func TestInterviewDrivenByHarness(t *testing.T) {
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	t.Setenv("HERMES_HOME", "/tmp/h")
	Register("interview", sdlcInterview())
	Register("verify-log", VerifyLog)
	c, out, e := run(t, nil, "interview", "start")
	if c != 0 {
		t.Fatal(e)
	}
	if !strings.Contains(out, `"detected_harness":"hermes"`) {
		t.Fatalf("no detected_harness: %s", out)
	}
	ans := map[string]string{"packs": "sdlc", "goals": "ship small PRs", "constraints": "none", "never": "force-push",
		"metrics": "", "amb.metrics": "PRs merged", "cadence": "on request", "harness": "", "sdlc.repo": "", "sdlc.merge": "REVIEWED"}
	for i := 0; ; i++ {
		o := ivNext(t, out)
		if o.Done {
			break
		}
		if i > 20 {
			t.Fatal("no end")
		}
		a, ok := ans[o.Question.ID]
		if !ok {
			t.Fatalf("unexpected %s", o.Question.ID)
		}
		if o.Question.ID == "harness" && !strings.Contains(out, `"hint":"You are running in hermes`) {
			t.Fatalf("harness question has no hint: %s", out)
		}
		if c, out, e = run(t, nil, "interview", "answer", o.Question.ID, a); c != 0 {
			t.Fatal(e)
		}
	}
	if !strings.Contains(out, `"step":"workflow"`) || !strings.Contains(out, `"intent_probed":false`) {
		t.Fatalf("no step before any workflow: %s", out)
	}
	if c, _, e := run(t, nil, "interview", "start"); c == 0 || !strings.Contains(e, "INTERVIEW_EXISTS") {
		t.Fatal(e)
	}
	// A clarify pass that tries to write config is refused and changes nothing.
	_ = os.WriteFile("bad.json", []byte(`{"questions":[],"gates":{"commands":{"test":"true"}}}`), 0o644)
	if c, _, e := run(t, nil, "interview", "clarify", "bad.json"); c == 0 || !strings.Contains(e, "INTERVIEW_CLARIFY_INVALID") {
		t.Fatal(e)
	}
	_ = os.WriteFile("ok.json", []byte(`{"questions":[{"text":"Which branch is protected?","why":"merge"}]}`), 0o644)
	if c, out, e := run(t, nil, "interview", "clarify", "ok.json"); c != 0 || !strings.Contains(out, `"added":1`) {
		t.Fatal(out, e)
	}
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_INCOMPLETE") {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "answer", "llm.1", "main"); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_NO_WORKFLOW") {
		t.Fatal(e)
	}
	_ = os.WriteFile("wf.yaml", []byte("id: ship-pr\nname: Ship a PR\ntrigger: on request\ndone_when: PR merged\nsteps:\n  - do: write the change\n    human_decides: false\n  - do: approve merge\n    human_decides: true\n"), 0o644)
	if c, out, e := run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 || !strings.Contains(out, `"workflows":1`) {
		t.Fatal(out, e)
	}
	_ = os.WriteFile("bad.yaml", []byte("id: X\n"), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "bad.yaml"); c == 0 || !strings.Contains(e, "WORKFLOW_INVALID") {
		t.Fatal(e)
	}
	_ = os.WriteFile("wf-clarify.yaml", []byte("id: ship-pr\nname: Ship a PR\ntrigger: on request\ndone_when: PR merged\nclarifications: [x]\nsteps:\n  - do: write the change\n"), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "wf-clarify.yaml"); c == 0 || !strings.Contains(e, "WORKFLOW_INVALID") {
		t.Fatal("workflow file with clarifications must be refused", e)
	}
	_ = os.WriteFile("two.yaml", append(append(must(os.ReadFile("wf.yaml")), []byte("---\n")...), must(os.ReadFile("wf.yaml"))...), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "two.yaml"); c == 0 || !strings.Contains(e, "exactly one workflow") {
		t.Fatal(e)
	}
	_ = os.WriteFile("wrapped.yaml", []byte("workflows:\n  - id: x\n"), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "wrapped.yaml"); c == 0 || !strings.Contains(e, "ONE workflow object") {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "workflow", "missing.yaml"); c == 0 || !strings.Contains(e, "cannot read workflow file") {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--prompt"); c == 0 || !strings.Contains(e, "INTERVIEW_INCOMPLETE") {
		t.Fatal("clarify --workflow must wait for gaps to be answered", e)
	}
	// Recording a workflow re-opens the interview with its gaps.
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_INCOMPLETE") || !strings.Contains(e, "wf.ship-pr.1.inputs") {
		t.Fatal(e)
	}
	gaps := map[string]string{
		"wf.ship-pr.1.inputs":   "issue",
		"wf.ship-pr.1.outputs":  "branch",
		"wf.ship-pr.2.inputs":   "PR",
		"wf.ship-pr.2.outputs":  "none",
		"wf.ship-pr.checked_by": "me",
		"wf.ship-pr.ships_to":   "main",
		"wf.ship-pr.example":    "none",
		"wf.ship-pr.schedule":   "none",
	}
	_, out, _ = run(t, nil, "interview", "next")
	answered := 0
	for ; ; answered++ {
		o := ivNext(t, out)
		if o.Done {
			break
		}
		a, ok := gaps[o.Question.ID]
		if !ok || answered > 10 {
			t.Fatalf("unexpected %s", o.Question.ID)
		}
		if c, out, e = run(t, nil, "interview", "answer", o.Question.ID, a); c != 0 {
			t.Fatal(e)
		}
	}
	if answered != 8 {
		t.Fatalf("answered %d gaps, want 8", answered)
	}
	// Before follow-up pass, done is refused.
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_WORKFLOW_UNPROBED") {
		t.Fatal(e)
	}
	if _, out, _ := run(t, nil, "interview", "next"); !strings.Contains(out, "clarify --workflow ship-pr --prompt") || !strings.Contains(out, `"step":"clarify"`) || !strings.Contains(out, `"workflow":"ship-pr"`) {
		t.Fatal(out)
	}
	if c, out, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "--prompt"); c != 0 || !strings.Contains(out, "ONE of their workflows") {
		t.Fatal(out, e)
	}
	_ = os.WriteFile("fu.json", []byte(`{"questions":[{"text":"What if CI is red?","why":"failure"}]}`), 0o644)
	if c, out, e := run(t, nil, "interview", "clarify", "--workflow", "ship-pr", "fu.json"); c != 0 || !strings.Contains(out, `"added":1`) {
		t.Fatal(out, e)
	}
	if c, _, e := run(t, nil, "interview", "answer", "wf.ship-pr.ask.1", "fix it first"); c != 0 {
		t.Fatal(e)
	}
	if _, out, _ := run(t, nil, "interview", "next"); !strings.Contains(out, `"step":"done"`) || !strings.Contains(out, `"intent_probed":true`) {
		t.Fatalf("no done step: %s", out)
	}
	c, out, e = run(t, nil, "interview", "done")
	if c != 0 {
		t.Fatal(e)
	}
	b, _ := os.ReadFile(".factory/intent.yaml")
	in, err := interview.ParseIntent(b)
	if err != nil || in.Packs[0] != "sdlc" || in.SuccessMetrics[0] != "PRs merged" || in.Pack["sdlc"]["merge_tier"] != "REVIEWED" || len(in.Clarifications) != 1 {
		t.Fatalf("%v %s", err, b)
	}
	if len(in.Workflows) != 1 || in.Workflows[0].Steps[1].HumanDecides == nil || !*in.Workflows[0].Steps[1].HumanDecides {
		t.Fatalf("%s", b)
	}
	if in.Workflows[0].Steps[0].Inputs[0] != "issue" || in.Workflows[0].ShipsTo != "main" {
		t.Fatalf("inputs/ships_to not folded: %s", b)
	}
	if len(in.Workflows[0].Clarifications) != 1 || in.Workflows[0].Clarifications[0] != "What if CI is red? → fix it first" {
		t.Fatalf("clarifications not folded: %s", b)
	}
	log, _ := os.ReadFile(".factory/events.jsonl")
	if !strings.Contains(string(log), `"intent_recorded"`) {
		t.Fatal("no intent_recorded event")
	}
	if c, _, e := run(t, nil, "verify-log"); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "x"}, "interview", "next"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatal(e)
	}
}

func must(b []byte, err error) []byte {
	if err != nil {
		panic(err)
	}
	return b
}

// finishWorkflows answers every gap question with "none" (or "me" for who), then runs the
// empty follow-up pass for each id.
func finishWorkflows(t *testing.T, ids ...string) {
	t.Helper()
	for i := 0; i < 60; i++ {
		c, out, e := run(t, nil, "interview", "next")
		if c != 0 {
			t.Fatal(e)
		}
		o := ivNext(t, out)
		if o.Done {
			break
		}
		a := "none"
		if strings.HasSuffix(o.Question.ID, ".who") {
			a = "me"
		}
		if c, _, e := run(t, nil, "interview", "answer", o.Question.ID, a); c != 0 {
			t.Fatal(e)
		}
	}
	if c, _, e := run(t, nil, "interview", "done"); c == 0 || !strings.Contains(e, "INTERVIEW_WORKFLOW_UNPROBED") {
		t.Fatal("done must wait for the follow-up pass", e)
	}
	for _, id := range ids {
		_ = os.WriteFile("none.json", []byte(`{"questions":[]}`), 0o644)
		if c, out, e := run(t, nil, "interview", "clarify", "--workflow", id, "--prompt"); c != 0 || !strings.Contains(out, "ONE of their workflows") {
			t.Fatal(out, e)
		}
		if c, _, e := run(t, nil, "interview", "clarify", "--workflow", id, "none.json"); c != 0 {
			t.Fatal(e)
		}
	}
}

// interviewDone drives a full interview with fixed answers (one workflow, its gaps, an empty
// follow-up pass) and runs `interview done`, which records the intent blob init checks.
func interviewDone(t *testing.T, harnessAnswer string) {
	t.Helper()
	Register("interview", sdlcInterview())
	ans := map[string]string{"packs": "sdlc", "goals": "ship small PRs", "constraints": "none", "never": "force-push",
		"metrics": "", "amb.metrics": "PRs merged", "cadence": "on request", "harness": harnessAnswer, "sdlc.repo": "", "sdlc.merge": "REVIEWED"}
	c, out, e := run(t, nil, "interview", "start")
	if c != 0 {
		t.Fatal(e)
	}
	for i := 0; ; i++ {
		o := ivNext(t, out)
		if o.Done {
			break
		}
		if i > 20 {
			t.Fatal("no end")
		}
		a, ok := ans[o.Question.ID]
		if !ok {
			t.Fatalf("unexpected %s", o.Question.ID)
		}
		if c, out, e = run(t, nil, "interview", "answer", o.Question.ID, a); c != 0 {
			t.Fatal(e)
		}
	}
	_ = os.WriteFile("wf.yaml", []byte("id: ship-pr\nname: Ship a PR\ntrigger: on request\ndone_when: PR merged\nsteps:\n  - do: write the change\n    human_decides: false\n"), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 {
		t.Fatal(e)
	}
	finishWorkflows(t, "ship-pr")
	if c, _, e := run(t, nil, "interview", "done"); c != 0 {
		t.Fatal(e)
	}
}

// AC-1..AC-3 through the CLI: a workflow whose step 1 is EFK's gets the optional schedule question
// right after its example; a bad answer exits 1 with WORKFLOW_INVALID and is not stored; a cron
// plus zone lands in intent.yaml as schedule and timezone.
func TestInterviewScheduleGap(t *testing.T) {
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	Register("interview", sdlcInterview())
	ans := map[string]string{"packs": "sdlc", "goals": "ship small PRs", "constraints": "none", "never": "force-push",
		"metrics": "", "amb.metrics": "PRs merged", "cadence": "on request", "harness": "", "sdlc.repo": "", "sdlc.merge": "REVIEWED"}
	c, out, e := run(t, nil, "interview", "start")
	for i := 0; c == 0 && !ivNext(t, out).Done; i++ {
		id := ivNext(t, out).Question.ID
		a, ok := ans[id]
		if !ok || i > 20 {
			t.Fatalf("unexpected %s", id)
		}
		c, out, e = run(t, nil, "interview", "answer", id, a)
	}
	if c != 0 {
		t.Fatal(e)
	}
	_ = os.WriteFile("wf.yaml", []byte("id: scan\nname: Morning scan\ntrigger: Every weekday at 08:30 New York time\ndone_when: shortlist saved\nsteps:\n  - do: pull movers\n    human_decides: false\n"), 0o644)
	if c, _, e := run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 {
		t.Fatal(e)
	}
	_, out, _ = run(t, nil, "interview", "next")
	prev := ""
	for i := 0; ; i++ {
		o := ivNext(t, out)
		if o.Done || i > 10 {
			t.Fatalf("no schedule question after %s: %s", prev, out)
		}
		if o.Question.ID == "wf.scan.schedule" {
			if prev != "wf.scan.example" || !o.Question.Optional {
				t.Fatalf("after %s: %+v", prev, o.Question)
			}
			break
		}
		prev = o.Question.ID
		if c, out, e = run(t, nil, "interview", "answer", prev, "none"); c != 0 {
			t.Fatal(e)
		}
	}
	for answer, want := range map[string]string{"every weekday": `"message":"scan: schedule: `, "30 8 * * 1-5 Mars/Base": `"message":"scan: timezone: `} {
		c, _, e := run(t, nil, "interview", "answer", "wf.scan.schedule", answer)
		if c != 1 || !strings.Contains(e, `"error_code":"WORKFLOW_INVALID"`) || !strings.Contains(e, want) || strings.Contains(e, "SCHEDULE_INVALID:") {
			t.Fatalf("%q: %d %s", answer, c, e)
		}
		if _, out, _ := run(t, nil, "interview", "next"); ivNext(t, out).Question == nil || ivNext(t, out).Question.ID != "wf.scan.schedule" {
			t.Fatalf("%q was stored: %s", answer, out)
		}
	}
	if c, _, e := run(t, nil, "interview", "answer", "wf.scan.schedule", "30 8 * * 1-5 America/New_York"); c != 0 {
		t.Fatal(e)
	}
	_ = os.WriteFile("none.json", []byte(`{"questions":[]}`), 0o644)
	if c, _, e := run(t, nil, "interview", "clarify", "--workflow", "scan", "none.json"); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "done"); c != 0 {
		t.Fatal(e)
	}
	b, _ := os.ReadFile(".factory/intent.yaml")
	in, err := interview.ParseIntent(b)
	if err != nil || len(in.Workflows) != 1 || in.Workflows[0].Schedule != "30 8 * * 1-5" || in.Workflows[0].Timezone != "America/New_York" ||
		!strings.Contains(string(b), "schedule: 30 8 * * 1-5\n") || !strings.Contains(string(b), "timezone: America/New_York\n") {
		t.Fatalf("%v\n%s", err, b)
	}
}

// sdlcInterview is the interview verb wired to a registry with the sdlc pack, as in cmd/efk.
func sdlcInterview() VerbFunc {
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	return Interview(reg)
}

// `interview answer packs marketing` fails fast with PACK_NOT_AVAILABLE naming the installed
// packs (from the effect registry, like init) and leaves state.json byte-identical, so the human
// answers again; `answer packs sdlc` still advances to goals.
func TestInterviewAnswerPacksRefusesUninstalled(t *testing.T) {
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	Register("interview", sdlcInterview())
	if c, _, e := run(t, nil, "interview", "start"); c != 0 {
		t.Fatal(e)
	}
	before, err := os.ReadFile(".factory/interview/state.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"marketing", "sdlc, marketing"} {
		c, _, e := run(t, nil, "interview", "answer", "packs", bad)
		if c == 0 || !strings.Contains(e, "PACK_NOT_AVAILABLE") || !strings.Contains(e, "marketing is not installed") || !strings.Contains(e, "installed: sdlc") {
			t.Fatalf("%q: exit %d: %s", bad, c, e)
		}
		after, _ := os.ReadFile(".factory/interview/state.json")
		if string(after) != string(before) {
			t.Fatalf("%q changed state:\n%s\n---\n%s", bad, before, after)
		}
		if _, out, _ := run(t, nil, "interview", "next"); ivNext(t, out).Question.ID != "packs" {
			t.Fatalf("%q advanced: %s", bad, out)
		}
	}
	c, out, e := run(t, nil, "interview", "answer", "packs", "sdlc")
	if c != 0 || ivNext(t, out).Question.ID != "goals" {
		t.Fatalf("sdlc: exit %d: %s %s", c, out, e)
	}
}

// The installed set comes from the registry, not a fixed list: with no pack registered even
// sdlc is refused ("installed: none"), and the set is never written to state.json.
func TestInterviewAnswerPacksUsesRegistry(t *testing.T) {
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	Register("interview", Interview(effect.NewRegistry()))
	if c, _, e := run(t, nil, "interview", "start"); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "interview", "answer", "packs", "sdlc"); c == 0 || !strings.Contains(e, "PACK_NOT_AVAILABLE") || !strings.Contains(e, "installed: none") {
		t.Fatalf("exit %d: %s", c, e)
	}
	Register("interview", sdlcInterview())
	if c, _, e := run(t, nil, "interview", "answer", "packs", "sdlc"); c != 0 {
		t.Fatal(e)
	}
	b, _ := os.ReadFile(".factory/interview/state.json")
	if strings.Contains(strings.ToLower(string(b)), "installed") {
		t.Fatalf("installed set persisted: %s", b)
	}
}

// interviewWith is the interview verb wired to a registry that holds the sdlc pack and one inert
// effect kind for each extra pack named: more packs installed than cmd/efk registers.
func interviewWith(t *testing.T, extra ...string) VerbFunc {
	t.Helper()
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	noop := func(context.Context, string, json.RawMessage, effect.ExecEnv) (json.RawMessage, error) {
		return nil, nil
	}
	for _, p := range extra {
		if err := reg.Register(effect.Kind{Name: p + ".noop", Pack: p, Schema: []byte(`{}`), Execute: noop}); err != nil {
			t.Fatal(err)
		}
	}
	return Interview(reg)
}

// ivErr decodes the efk error JSON an interview verb wrote to stderr.
func ivErr(t *testing.T, stderr string) efkerr.Error {
	t.Helper()
	var e efkerr.Error
	if err := json.Unmarshal([]byte(stderr), &e); err != nil {
		t.Fatalf("stderr is not an efk error (%v): %q", err, stderr)
	}
	return e
}

// ivAnswers reads the answers out of .factory/interview/state.json.
func ivAnswers(t *testing.T) map[string]string {
	t.Helper()
	b, err := os.ReadFile(".factory/interview/state.json")
	if err != nil {
		t.Fatal(err)
	}
	var st struct {
		Answers map[string]string `json:"answers"`
	}
	if err := json.Unmarshal(b, &st); err != nil {
		t.Fatal(err)
	}
	return st.Answers
}

// answerAll answers each question `next` returns (out is a `next` or `answer` result) from ans
// until none is left; it returns the ids asked and the last result.
func answerAll(t *testing.T, out string, ans map[string]string) ([]string, string) {
	t.Helper()
	var asked []string
	for i := 0; ; i++ {
		o := ivNext(t, out)
		if o.Done {
			return asked, out
		}
		id := o.Question.ID
		a, ok := ans[id]
		if !ok || i > 30 {
			t.Fatalf("unexpected question %s after %v", id, asked)
		}
		asked = append(asked, id)
		var c int
		var e string
		if c, out, e = run(t, nil, "interview", "answer", id, a); c != 0 {
			t.Fatalf("answer %s: %s", id, e)
		}
	}
}

// finishInterview records one workflow, answers its gaps, runs its empty follow-up pass and
// `interview done`, as interviewDone does after the graph's own questions.
func finishInterview(t *testing.T) {
	t.Helper()
	wf := "id: ship-pr\nname: Ship a PR\ntrigger: on request\ndone_when: PR merged\nsteps:\n  - do: write the change\n    human_decides: false\n"
	if err := os.WriteFile("wf.yaml", []byte(wf), 0o644); err != nil {
		t.Fatal(err)
	}
	if c, _, e := run(t, nil, "interview", "workflow", "wf.yaml"); c != 0 {
		t.Fatal(e)
	}
	finishWorkflows(t, "ship-pr")
	if c, _, e := run(t, nil, "interview", "done"); c != 0 {
		t.Fatal(e)
	}
}

// The case variants a human types are one pack: " SDLC, sdlc " is stored as sdlc, the sdlc
// questions are asked, and the intent names the pack once, spelled as init expects it.
func TestInterviewCaseVariantPacksAskThePackQuestions(t *testing.T) {
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	Register("interview", sdlcInterview())
	c, out, e := run(t, nil, "interview", "start")
	if c != 0 {
		t.Fatal(e)
	}
	withStdin(t, " SDLC, sdlc \n")
	if c, out, e = run(t, nil, "interview", "answer", "packs", "--stdin"); c != 0 {
		t.Fatal(e)
	}
	if got := ivAnswers(t)["packs"]; got != "sdlc" {
		t.Fatalf("stored %q, want sdlc", got)
	}
	asked, _ := answerAll(t, out, map[string]string{"goals": "ship small PRs", "constraints": "none", "never": "force-push", "metrics": "",
		"amb.metrics": "PRs merged", "cadence": "on request", "harness": "", "sdlc.repo": "acme/widget", "sdlc.merge": "reviewed"})
	if !slices.Contains(asked, "sdlc.repo") || !slices.Contains(asked, "sdlc.merge") {
		t.Fatalf("the sdlc questions were skipped: %v", asked)
	}
	finishInterview(t)
	b, _ := os.ReadFile(".factory/intent.yaml")
	in, err := interview.ParseIntent(b)
	if err != nil || !slices.Equal(in.Packs, []string{"sdlc"}) || in.Pack["sdlc"]["repo"] != "acme/widget" || in.Pack["sdlc"]["merge_tier"] != "REVIEWED" {
		t.Fatalf("%v\n%s", err, b)
	}
}

// An interview an older efk let take an uninstalled pack (it accepted any offered pack) recovers
// through the normal verbs: show and next say it is not finished and ask packs again, done refuses
// and writes nothing, answering packs replaces the stale value and keeps every other answer, and
// the rest of the flow, init included, goes through.
func TestInterviewRecoversFromAnUninstalledPackAnsweredEarlier(t *testing.T) {
	repo, _ := discSetup(t, &cliSrc{fail: true})
	clearHarnessEnv(t)
	t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(repo))
	Register("kit", Kit(effect.NewRegistry()))
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("init", Init(reg))
	refuseGit(t)

	// Before the check existed marketing counted as installed; a registry that holds it stands in.
	Register("interview", interviewWith(t, "marketing"))
	c, out, e := run(t, nil, "interview", "start")
	if c != 0 {
		t.Fatal(e)
	}
	answerAll(t, out, map[string]string{"packs": "marketing", "goals": "grow the brand", "constraints": "none", "never": "post unreviewed",
		"metrics": "", "amb.metrics": "followers", "cadence": "weekly", "harness": "", "marketing.clients": "clients/acme",
		"marketing.networks": "linkedin", "marketing.cadence": "", "marketing.voice": ""})
	finishInterview(t)
	legacyIntent, _ := os.ReadFile(".factory/intent.yaml")
	legacy := ivAnswers(t)
	intents := strings.Count(string(must(os.ReadFile(".factory/events.jsonl"))), `"intent_recorded"`)

	// The dead end: init refuses the marketing intent, and its remediation names the way out.
	c, _, stderr := run(t, nil, "init", "--mode", "folder", "--from-intent", ".factory/intent.yaml")
	initErr := ivErr(t, stderr)
	if c == 0 || initErr.Code != "PACK_NOT_AVAILABLE" {
		t.Fatalf("init: exit %d: %s", c, stderr)
	}
	for _, want := range []string{"efk interview answer packs <installed pack>", "efk interview done", "efk discover"} {
		if !strings.Contains(initErr.Remediation, want) {
			t.Errorf("remediation lacks %q: %s", want, initErr.Remediation)
		}
	}

	// This efk installs sdlc only.
	Register("interview", sdlcInterview())
	_, out, _ = run(t, nil, "interview", "show")
	var shown struct {
		Done    bool
		Answers map[string]string
	}
	if err := json.Unmarshal([]byte(out), &shown); err != nil || shown.Done || shown.Answers["packs"] != "marketing" {
		t.Fatalf("show: %v %s", err, out)
	}
	_, out, _ = run(t, nil, "interview", "next")
	o := ivNext(t, out)
	if o.Done || o.Question == nil || o.Question.ID != "packs" || !slices.Equal(o.Question.Choices, []string{"sdlc"}) {
		t.Fatalf("next must ask packs again, offering sdlc only: %s", out)
	}
	c, _, stderr = run(t, nil, "interview", "done")
	doneErr := ivErr(t, stderr)
	if c != 1 || doneErr.Code != "PACK_NOT_AVAILABLE" || doneErr.Message != "packs: marketing is not installed (planned for M10); installed: sdlc" || doneErr.Remediation == "" {
		t.Fatalf("done: exit %d: %s", c, stderr)
	}
	if got, _ := os.ReadFile(".factory/intent.yaml"); string(got) != string(legacyIntent) {
		t.Fatalf("done rewrote intent.yaml:\n%s", got)
	}
	if n := strings.Count(string(must(os.ReadFile(".factory/events.jsonl"))), `"intent_recorded"`); n != intents {
		t.Fatalf("done recorded an intent: %d events, was %d", n, intents)
	}

	// Answering packs replaces the stale value, keeps everything else and asks only the sdlc questions.
	c, out, e = run(t, nil, "interview", "answer", "packs", "sdlc")
	if c != 0 || ivNext(t, out).Question == nil || ivNext(t, out).Question.ID != "sdlc.repo" {
		t.Fatalf("answer packs sdlc: exit %d: %s %s", c, out, e)
	}
	want := maps.Clone(legacy)
	want["packs"] = "sdlc"
	if got := ivAnswers(t); !maps.Equal(got, want) {
		t.Fatalf("answers after the re-answer:\n%v\nwant\n%v", got, want)
	}
	asked, out := answerAll(t, out, map[string]string{"sdlc.repo": "", "sdlc.merge": "REVIEWED"})
	if !slices.Equal(asked, []string{"sdlc.repo", "sdlc.merge"}) || !strings.Contains(out, `"step":"done"`) {
		t.Fatalf("asked %v: %s", asked, out)
	}
	if c, _, e := run(t, nil, "interview", "done"); c != 0 {
		t.Fatal(e)
	}
	b, _ := os.ReadFile(".factory/intent.yaml")
	in, err := interview.ParseIntent(b)
	if err != nil || !slices.Equal(in.Packs, []string{"sdlc"}) || in.Pack["sdlc"]["merge_tier"] != "REVIEWED" || in.Pack["marketing"] != nil || !slices.Equal(in.Goals, []string{"grow the brand"}) {
		t.Fatalf("%v\n%s", err, b)
	}

	bin := t.TempDir()
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte("#!/bin/sh\n"), 0o755)
	t.Setenv("PATH", bin)
	declineAll(t, ".factory")
	if c, out, e := run(t, nil, "init", "--mode", "folder", "--from-intent", ".factory/intent.yaml"); c != 0 {
		t.Fatalf("init after the re-answer: exit %d: %s %s", c, out, e)
	}
	if cfg, _ := os.ReadFile(".factory/efk.yaml"); !strings.Contains(string(cfg), "packs: [sdlc]") {
		t.Fatalf("%s", cfg)
	}
}

// `next` offers only the packs this efk can compile as the packs question's choices (the YAML is
// unchanged and every other question keeps its choices), so a wizard built on it cannot offer a
// pack that init would refuse.
func TestInterviewNextOffersOnlyInstalledPacks(t *testing.T) {
	t.Chdir(t.TempDir())
	clearHarnessEnv(t)
	for _, tc := range []struct {
		name string
		verb VerbFunc
		want []string
	}{
		{"sdlc only", sdlcInterview(), []string{"sdlc"}},
		{"sdlc and trading", interviewWith(t, "trading"), []string{"sdlc", "trading"}},
		{"nothing installed", Interview(effect.NewRegistry()), nil},
	} {
		Register("interview", tc.verb)
		if _, err := os.Stat(".factory/interview/state.json"); err != nil {
			if c, _, e := run(t, nil, "interview", "start"); c != 0 {
				t.Fatal(e)
			}
		}
		before := must(os.ReadFile(".factory/interview/state.json"))
		_, out, _ := run(t, nil, "interview", "next")
		o := ivNext(t, out)
		if o.Question == nil || o.Question.ID != "packs" || !slices.Equal(o.Question.Choices, tc.want) {
			t.Fatalf("%s: %s", tc.name, out)
		}
		if after := must(os.ReadFile(".factory/interview/state.json")); string(after) != string(before) {
			t.Fatalf("%s: next wrote state", tc.name)
		}
	}
	Register("interview", sdlcInterview())
	_, out, _ := run(t, nil, "interview", "next")
	for _, a := range []string{"sdlc", "g", "none", "x", "m", "daily"} {
		o := ivNext(t, out)
		var c int
		var e string
		if c, out, e = run(t, nil, "interview", "answer", o.Question.ID, a); c != 0 {
			t.Fatal(e)
		}
	}
	if o := ivNext(t, out); o.Question == nil || o.Question.ID != "harness" || len(o.Question.Choices) != 5 {
		t.Fatalf("other questions keep their choices: %s", out)
	}
}

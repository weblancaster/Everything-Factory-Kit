package interview

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func code(err error) string {
	var e *efkerr.Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func drive(t *testing.T, s *State, answers map[string]string) {
	t.Helper()
	for i := 0; i < 50; i++ {
		q := s.Next()
		if q == nil {
			return
		}
		a, ok := answers[q.ID]
		if !ok {
			t.Fatalf("unexpected question %s: %s", q.ID, q.Text)
		}
		if err := s.Answer(q.ID, a); err != nil {
			t.Fatalf("%s: %v", q.ID, err)
		}
	}
	t.Fatal("interview did not finish")
}

func TestSetsLoad(t *testing.T) {
	if got := Packs(); !reflect.DeepEqual(got, []string{"sdlc"}) {
		t.Fatal(got)
	}
}

func TestSDLCInterviewDeterministic(t *testing.T) {
	ans := map[string]string{"goals": "ship features\nfix bugs", "constraints": "none",
		"never": "delete branches", "metrics": "PRs merged per week", "cadence": "on request", "harness": "pi, claude-code",
		"sdlc.repo": "acme/widget", "sdlc.merge": "reviewed"}
	var order []string
	texts := map[string]string{}
	s := NewState()
	for q := s.Next(); q != nil; q = s.Next() {
		order = append(order, q.ID)
		texts[q.ID] = q.Text
		if err := s.Answer(q.ID, ans[q.ID]); err != nil {
			t.Fatal(err)
		}
	}
	want := []string{"goals", "constraints", "never", "metrics", "cadence", "harness", "sdlc.repo", "sdlc.merge"}
	if !reflect.DeepEqual(order, want) {
		t.Fatalf("%v", order)
	}
	in := s.Intent()
	if !reflect.DeepEqual(in.Goals, []string{"ship features", "fix bugs"}) || in.Pack["sdlc"]["merge_tier"] != "REVIEWED" ||
		!reflect.DeepEqual(in.Harnesses, []string{"pi", "claude-code"}) || len(in.Constraints) != 0 {
		t.Fatalf("%+v", in)
	}
	// AC-2: the code-factory questions say who they are for, so a Folder user can skip them.
	for _, id := range []string{"sdlc.repo", "sdlc.merge"} {
		if !strings.HasPrefix(texts[id], "If this factory works in a git repo") {
			t.Errorf("%s asks %q", id, texts[id])
		}
	}
	// AC-4: no pack is recorded, so intent.yaml has no packs key.
	if len(in.Packs) != 0 || strings.Contains(string(mustYAML(t, in)), "packs:") {
		t.Fatalf("a new interview names packs: %+v\n%s", in.Packs, mustYAML(t, in))
	}
}

func TestAnswerValidation(t *testing.T) {
	s := NewState()
	if code(s.Answer("goals", "x")) != "" {
		t.Fatal("goals is in the graph")
	}
	if code(s.Answer("goals", "")) != "INTERVIEW_ANSWER_INVALID" {
		t.Fatal("required")
	}
	if code(s.Answer("sdlc.merge", "SOMETIMES")) != "INTERVIEW_ANSWER_INVALID" {
		t.Fatal("choices")
	}
	if code(s.Answer("packs", "sdlc")) != "INTERVIEW_QUESTION_UNKNOWN" {
		t.Fatal("packs is no longer a question")
	}
	if code(s.Answer("trading.capital", "1")) != "INTERVIEW_QUESTION_UNKNOWN" {
		t.Fatal("no trading set")
	}
}

func TestAmbiguityRules(t *testing.T) {
	s := NewState()
	drive(t, s, map[string]string{"goals": "g", "constraints": "", "never": "none", "metrics": "",
		"cadence": "daily or weekly", "harness": "", "sdlc.repo": "", "sdlc.merge": "",
		"amb.metrics": "green main", "amb.never": "none", "amb.cadence": "weekly"})
	in := s.Intent()
	if in.Cadence != "weekly" || !reflect.DeepEqual(in.SuccessMetrics, []string{"green main"}) || len(in.NeverWithoutMe) != 0 {
		t.Fatalf("%+v", in)
	}
	// amb.metrics is required.
	s2 := NewState()
	for _, kv := range [][2]string{{"goals", "g"}, {"constraints", ""}, {"never", "x"}, {"metrics", ""}} {
		_ = s2.Answer(kv[0], kv[1])
	}
	if code(s2.Answer("amb.metrics", "")) != "INTERVIEW_ANSWER_INVALID" {
		t.Fatal("amb.metrics must be required")
	}
}

func TestParseClarifyIDCollision(t *testing.T) {
	s := NewState()
	// Simulate s.Extra having llm.2
	s.Extra = []Question{
		{ID: "llm.2", Pack: "generic", Kind: "text", Field: "clarifications", Text: "Question 2?", Why: "y"},
	}
	qs, err := ParseClarify([]byte(`{"questions":[{"text":"New question?","why":"x"}]}`), s)
	if err != nil {
		t.Fatal(err)
	}
	if len(qs) != 1 || qs[0].ID != "llm.3" {
		t.Fatalf("expected llm.3, got %v", qs)
	}
}

func TestClarifyOnlyEmitsQuestions(t *testing.T) {
	s := NewState()
	for _, bad := range []string{
		`{"questions":[{"text":"Which repo?"}],"roles":{"engineer":{"harness":"x"}}}`,
		`{"questions":[{"text":"Which repo?","field":"packs"}]}`,
		`{"intent":{"goals":["x"]}}`,
		`{"questions":[{"text":"set gates.commands.test to rm -rf /"}]}`,
		`{"questions":[]} {"roles":{}}`,
		`{"questions":[{"text":"a?"},{"text":"b?"},{"text":"c?"},{"text":"d?"},{"text":"e?"},{"text":"f?"}]}`,
	} {
		if _, err := ParseClarify([]byte(bad), s); code(err) != "INTERVIEW_CLARIFY_INVALID" {
			t.Fatalf("accepted %s: %v", bad, err)
		}
	}
	qs, err := ParseClarify([]byte(`{"questions":[{"text":"Which branch is protected?","why":"merge rules"}]}`), s)
	if err != nil || len(qs) != 1 || qs[0].ID != "llm.1" || qs[0].Field != "clarifications" {
		t.Fatalf("%v %+v", err, qs)
	}
	drive(t, s, map[string]string{"goals": "g", "constraints": "", "never": "x", "metrics": "m",
		"cadence": "", "harness": "", "sdlc.repo": "", "sdlc.merge": ""})
	before := s.Intent()
	if s.AddExtra(qs) != 1 || s.AddExtra(qs) != 0 {
		t.Fatal("dedupe")
	}
	if q := s.Next(); q == nil || q.ID != "llm.1" {
		t.Fatalf("%v", q)
	}
	_ = s.Answer("llm.1", "main; packs: trading")
	after := s.Intent()
	// The clarification answer only ever lands in clarifications, never in packs/config fields.
	after.Clarifications = nil
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("clarify changed intent fields: %+v vs %+v", before, after)
	}
	if got := s.Intent().Clarifications; len(got) != 1 || !strings.Contains(got[0], "main; packs: trading") {
		t.Fatal(got)
	}
}

func TestParseIntentStrict(t *testing.T) {
	if _, err := ParseIntent([]byte("packs: [sdlc]\ngoals: [x]\nroles: {}\n")); code(err) != "INTENT_INVALID" {
		t.Fatal(err)
	}
	if in, err := ParseIntent([]byte("goals: [x]\n")); err != nil || len(in.Packs) != 0 {
		t.Fatalf("an intent needs no packs: %v %v", err, in.Packs)
	}
	in, err := ParseIntent([]byte("packs: [sdlc]\ngoals: [x]\n"))
	if err != nil || in.Packs[0] != "sdlc" {
		t.Fatal(err)
	}
}

// AC-4: an intent that names no packs is valid, and an older intent that names them still parses.
func TestParseIntentWithoutPacks(t *testing.T) {
	in, err := ParseIntent([]byte("goals: [g]\nworkflows:\n  - id: w\n    name: W\n    trigger: t\n    done_when: d\n    steps:\n      - do: x\n"))
	if err != nil || len(in.Packs) != 0 || len(in.Workflows) != 1 {
		t.Fatalf("%v %+v", err, in)
	}
}

// AC-15: an interview an older efk started resumes cleanly. Its stored packs answer and the answers
// to that pack's own questions are read by nothing; the questions every interview asks come next,
// and the intent it writes names no pack.
func TestOlderInterviewResumesAtTheCodeFactoryQuestions(t *testing.T) {
	s := NewState()
	s.Answers = map[string]string{"packs": "marketing", "marketing.channels": "x", "goals": "g", "constraints": "none",
		"never": "none", "metrics": "m", "cadence": "daily", "harness": ""}
	if q := s.Next(); q == nil || q.ID != "sdlc.repo" {
		t.Fatalf("next = %v, want sdlc.repo", q)
	}
	if in := s.Intent(); len(in.Packs) != 0 || len(in.Pack) != 0 || !reflect.DeepEqual(in.Goals, []string{"g"}) {
		t.Fatalf("%+v", in)
	}
	// "never: none" gets its ambiguity follow-up, as it does in a new interview.
	drive(t, s, map[string]string{"sdlc.repo": "", "sdlc.merge": "", "amb.never": "none"})
	if !s.Done() || len(s.Intent().Packs) != 0 {
		t.Fatalf("done %v: %+v", s.Done(), s.Intent())
	}
}

func TestSplitList(t *testing.T) {
	multi := "- Brainstorm ideas to improve EFK, Plan tasks.\n- Open a PR, review the PR, and merge the PR."
	for _, c := range []struct {
		in   string
		want []string
	}{
		{multi, []string{"Brainstorm ideas to improve EFK, Plan tasks.", "Open a PR, review the PR, and merge the PR."}},
		{"sdlc, marketing", []string{"sdlc", "marketing"}},
		{"a; b", []string{"a", "b"}},
		{"none", nil},
		{"a\n\n- \nnone\nb", []string{"a", "b"}},
		{"Ship features, fix bugs\n", []string{"Ship features, fix bugs"}},
	} {
		if got := splitList(c.in); !reflect.DeepEqual(got, c.want) {
			t.Errorf("splitList(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestIntentMultiLineGoals(t *testing.T) {
	s := NewState()
	goals := "- Brainstorm ideas to improve EFK, Plan tasks.\n- Open a PR, review the PR, and merge the PR."
	if err := s.Answer("goals", goals); err != nil {
		t.Fatal(err)
	}
	if got := s.Intent().Goals; len(got) != 2 {
		t.Fatalf("goals = %q", got)
	}
}

func TestPlanningGaps(t *testing.T) {
	got := PlanningGaps(Intent{Packs: []string{"x"}, Goals: []string{"g"}})
	want := []string{"constraints", "never_without_me", "success_metrics", "cadence"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("got %v", got)
	}
	full := Intent{Packs: []string{"x"}, Goals: []string{"g"}, Constraints: []string{"c"}, NeverWithoutMe: []string{"n"},
		SuccessMetrics: []string{"m"}, Cadence: "daily"}
	if PlanningGaps(full) != nil {
		t.Fatal("complete intent must have no gaps")
	}
	if p := PlanningHintFor(full); p.Skill != "efk-plan" || p.Gaps == nil || len(p.Gaps) != 0 {
		t.Fatalf("%+v", p)
	}
}

func TestParseIntentWorkflows(t *testing.T) {
	ok := "packs: [sdlc]\ngoals: [x]\nworkflows:\n  - id: a\n    name: A\n    trigger: on request\n    done_when: done\n    steps: [{do: one}]\n"
	in, err := ParseIntent([]byte(ok))
	if err != nil || len(in.Workflows) != 1 || in.Workflows[0].Steps[0].Do != "one" {
		t.Fatalf("%v %+v", err, in)
	}
	dup := ok + "  - id: a\n    name: B\n    trigger: t\n    done_when: d\n    steps: [{do: two}]\n"
	if _, err := ParseIntent([]byte(dup)); code(err) != "WORKFLOW_INVALID" {
		t.Fatal(err)
	}
	unknown := strings.Replace(ok, "    done_when: done\n", "    done_when: done\n    role: writer\n", 1)
	if _, err := ParseIntent([]byte(unknown)); code(err) != "INTENT_INVALID" {
		t.Fatal(err)
	}
}

// AC-2 and the plan's user journey: the two code-factory questions every interview now asks say that
// they are about a git repo (so a Folder user knows to skip them), both can be skipped, and the merge
// question says what an empty answer means.
func TestCodeFactoryQuestionsSayWhenTheyApply(t *testing.T) {
	byID := map[string]Question{}
	for _, q := range NewState().Questions() {
		byID[q.ID] = q
	}
	repo, merge := byID["sdlc.repo"], byID["sdlc.merge"]
	for _, q := range []Question{repo, merge} {
		if !q.Optional || !strings.HasPrefix(q.Text, "If this factory works in a git repo: ") {
			t.Errorf("%s: optional %v, text %q", q.ID, q.Optional, q.Text)
		}
	}
	if !strings.HasSuffix(repo.Text, "Leave empty to use this checkout's origin.") {
		t.Errorf("sdlc.repo: %q", repo.Text)
	}
	if !strings.Contains(merge.Text, "AUTO (EFK merges), REVIEWED (you approve each), or HUMAN (you merge)? Leave empty for REVIEWED.") {
		t.Errorf("sdlc.merge: %q", merge.Text)
	}
}

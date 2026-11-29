package interview

import (
	"errors"
	"maps"
	"reflect"
	"slices"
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
	if got := Packs(); !reflect.DeepEqual(got, []string{"marketing", "sdlc", "trading"}) {
		t.Fatal(got)
	}
	if Milestone("trading") != "M8" || Milestone("marketing") != "M10" {
		t.Fatal("milestones")
	}
}

func TestSDLCInterviewDeterministic(t *testing.T) {
	ans := map[string]string{"packs": "sdlc", "goals": "ship features\nfix bugs", "constraints": "none",
		"never": "delete branches", "metrics": "PRs merged per week", "cadence": "on request", "harness": "pi, claude-code",
		"sdlc.repo": "acme/widget", "sdlc.merge": "reviewed"}
	var order []string
	s := NewState()
	for q := s.Next(); q != nil; q = s.Next() {
		order = append(order, q.ID)
		if err := s.Answer(q.ID, ans[q.ID]); err != nil {
			t.Fatal(err)
		}
	}
	want := []string{"packs", "goals", "constraints", "never", "metrics", "cadence", "harness", "sdlc.repo", "sdlc.merge"}
	if !reflect.DeepEqual(order, want) {
		t.Fatalf("%v", order)
	}
	in := s.Intent()
	if !reflect.DeepEqual(in.Goals, []string{"ship features", "fix bugs"}) || in.Pack["sdlc"]["merge_tier"] != "REVIEWED" ||
		!reflect.DeepEqual(in.Harnesses, []string{"pi", "claude-code"}) || len(in.Constraints) != 0 {
		t.Fatalf("%+v", in)
	}
}

func TestAnswerValidation(t *testing.T) {
	s := NewState()
	if code(s.Answer("goals", "x")) != "" {
		t.Fatal("goals is in the graph")
	}
	if code(s.Answer("packs", "")) != "INTERVIEW_ANSWER_INVALID" {
		t.Fatal("required")
	}
	if code(s.Answer("packs", "sdlc, crypto")) != "INTERVIEW_ANSWER_INVALID" {
		t.Fatal("choices")
	}
	if code(s.Answer("trading.capital", "1")) != "INTERVIEW_QUESTION_UNKNOWN" {
		t.Fatal("trading not chosen")
	}
}

func TestAmbiguityRules(t *testing.T) {
	s := NewState()
	drive(t, s, map[string]string{"packs": "sdlc", "goals": "g", "constraints": "", "never": "none", "metrics": "",
		"cadence": "daily or weekly", "harness": "", "sdlc.repo": "", "sdlc.merge": "",
		"amb.metrics": "green main", "amb.never": "none", "amb.cadence": "weekly"})
	in := s.Intent()
	if in.Cadence != "weekly" || !reflect.DeepEqual(in.SuccessMetrics, []string{"green main"}) || len(in.NeverWithoutMe) != 0 {
		t.Fatalf("%+v", in)
	}
	// amb.metrics is required.
	s2 := NewState()
	for _, kv := range [][2]string{{"packs", "sdlc"}, {"goals", "g"}, {"constraints", ""}, {"never", "x"}, {"metrics", ""}} {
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
	drive(t, s, map[string]string{"packs": "sdlc", "goals": "g", "constraints": "", "never": "x", "metrics": "m",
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
	if _, err := ParseIntent([]byte("goals: [x]\n")); code(err) != "INTENT_INVALID" {
		t.Fatal(err)
	}
	in, err := ParseIntent([]byte("packs: [sdlc]\ngoals: [x]\n"))
	if err != nil || in.Packs[0] != "sdlc" {
		t.Fatal(err)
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
	if err := s.Answer("packs", "sdlc"); err != nil {
		t.Fatal(err)
	}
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

// A packs answer naming a pack outside Installed fails PACK_NOT_AVAILABLE on question 1, names
// the pack and the installed set, and records nothing; an installed pack is still accepted.
func TestAnswerPacksMustBeInstalled(t *testing.T) {
	s := NewState()
	s.Installed = []string{"sdlc"}
	for _, bad := range []string{"marketing", "sdlc, Marketing", "trading"} {
		err := s.Answer("packs", bad)
		if code(err) != "PACK_NOT_AVAILABLE" || !strings.Contains(err.Error(), "installed: sdlc") {
			t.Fatalf("%q: %v", bad, err)
		}
		if p := strings.ToLower(strings.TrimSpace(bad[strings.LastIndex(bad, ",")+1:])); !strings.Contains(err.Error(), p+" is not installed") {
			t.Fatalf("%q: error does not name %s: %v", bad, p, err)
		}
		if len(s.Answers) != 0 || s.Next() == nil || s.Next().ID != "packs" {
			t.Fatalf("%q recorded: %v next=%v", bad, s.Answers, s.Next())
		}
	}
	if err := s.Answer("packs", "SDLC"); err != nil {
		t.Fatal(err)
	}
	if s.Answers["packs"] != "sdlc" || s.Next().ID != "goals" {
		t.Fatalf("sdlc not recorded as the choice spells it: %v", s.Answers)
	}
	// Choices still come first: an unknown pack is INTERVIEW_ANSWER_INVALID, not PACK_NOT_AVAILABLE.
	if code((&State{Answers: map[string]string{}, Installed: s.Installed}).Answer("packs", "crypto")) != "INTERVIEW_ANSWER_INVALID" {
		t.Fatal("choices")
	}
	// Installed nil (library callers) keeps the old behaviour: any offered pack is accepted.
	if err := NewState().Answer("packs", "marketing"); err != nil {
		t.Fatal(err)
	}
}

// Pack names are stored as the packs question spells them, once each, before and after the
// installed check: the graph looks a pack's questions up by name, so "SDLC" must not skip them.
func TestAnswerPacksStoresTheChoicesSpelling(t *testing.T) {
	for _, c := range []struct {
		name      string
		installed []string
		in        string
		want      string
	}{
		{"upper case", []string{"sdlc"}, "SDLC", "sdlc"},
		{"case variant and duplicate", []string{"sdlc"}, " SDLC, sdlc ", "sdlc"},
		{"lines", []string{"sdlc"}, "sdlc\nSDLC\n", "sdlc"},
		{"bullets", []string{"sdlc"}, "- Sdlc\n- sdlc", "sdlc"},
		{"first spelling order", []string{"sdlc", "trading"}, "TRADING; Sdlc, trading", "trading, sdlc"},
		{"no installed set", nil, "MARKETING, marketing", "marketing"},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := NewState()
			s.Installed = c.installed
			if err := s.Answer("packs", c.in); err != nil {
				t.Fatal(err)
			}
			if got := s.Answers["packs"]; got != c.want {
				t.Fatalf("stored %q, want %q", got, c.want)
			}
			want := splitList(c.want)
			if got := s.Intent().Packs; !slices.Equal(got, want) {
				t.Fatalf("intent packs %v, want %v", got, want)
			}
			asked := map[string]bool{}
			for _, q := range s.Questions() {
				asked[q.ID] = true
			}
			for _, p := range want {
				for _, q := range sets[p].Questions {
					if !asked[q.ID] {
						t.Errorf("%s: the %s questions are not asked", q.ID, p)
					}
				}
			}
		})
	}
	// A refused answer records nothing, whatever its spelling.
	s := NewState()
	s.Installed = []string{"sdlc"}
	for _, bad := range []string{"MARKETING", "SDLC, Marketing, marketing", "Sdlc\nTrading"} {
		if code(s.Answer("packs", bad)) != "PACK_NOT_AVAILABLE" || len(s.Answers) != 0 {
			t.Fatalf("%q: answers %v", bad, s.Answers)
		}
	}
}

// legacyMarketing is an interview an efk without the installed check wrote: it took marketing at
// the packs question and went on to answer everything the graph then asked.
func legacyMarketing(t *testing.T) *State {
	t.Helper()
	s := NewState()
	drive(t, s, map[string]string{"packs": "marketing", "goals": "grow the brand", "constraints": "none", "never": "post unreviewed",
		"metrics": "followers", "cadence": "weekly", "harness": "", "marketing.clients": "clients/acme", "marketing.networks": "linkedin",
		"marketing.cadence": "3 per week", "marketing.voice": "plain"})
	if !s.Done() {
		t.Fatal("the legacy interview is not complete")
	}
	return s
}

// A stored packs answer outside Installed is not an answer: next asks it again, the interview is
// not done, the intent holds no pack, and answering it again replaces the value and keeps the rest.
func TestStoredUninstalledPackIsAskedAgain(t *testing.T) {
	s := legacyMarketing(t)
	// Without an installed set (library callers) the stored answer stands.
	if s.Next() != nil || s.CheckPacks() != nil || !slices.Equal(s.Intent().Packs, []string{"marketing"}) {
		t.Fatalf("no Installed set: next=%v check=%v", s.Next(), s.CheckPacks())
	}
	s.Installed = []string{"sdlc"}
	if q := s.Next(); q == nil || q.ID != "packs" || s.Done() {
		t.Fatalf("next = %v, done = %v; want the packs question again", q, s.Done())
	}
	err := s.CheckPacks()
	if code(err) != "PACK_NOT_AVAILABLE" || err.Error() != "PACK_NOT_AVAILABLE: packs: marketing is not installed (planned for M10); installed: sdlc" {
		t.Fatalf("%v", err)
	}
	if in := s.Intent(); len(in.Packs) != 0 || len(in.Pack) != 0 || !slices.Equal(in.Goals, []string{"grow the brand"}) {
		t.Fatalf("the uninstalled pack is still in the intent: %+v", in)
	}
	for _, q := range s.Questions() {
		if q.Pack == "marketing" {
			t.Fatalf("%s is still in the graph", q.ID)
		}
	}
	kept := maps.Clone(s.Answers)
	if err := s.Answer("packs", "sdlc"); err != nil {
		t.Fatal(err)
	}
	for id, a := range kept {
		if id != "packs" && s.Answers[id] != a {
			t.Fatalf("answer %s changed: %q", id, s.Answers[id])
		}
	}
	if len(s.Answers) != len(kept) || s.Answers["packs"] != "sdlc" || s.CheckPacks() != nil {
		t.Fatalf("answers %v", s.Answers)
	}
	if q := s.Next(); q == nil || q.ID != "sdlc.repo" {
		t.Fatalf("next = %v, want the first sdlc question", q)
	}
	drive(t, s, map[string]string{"sdlc.repo": "acme/widget", "sdlc.merge": "REVIEWED"})
	if in := s.Intent(); !slices.Equal(in.Packs, []string{"sdlc"}) || in.Pack["sdlc"]["merge_tier"] != "REVIEWED" || in.Pack["marketing"] != nil {
		t.Fatalf("%+v", in)
	}
}

// Whatever mix of packs is stored, one uninstalled name sends the interview back to the packs
// question, and the first such name is the one reported.
func TestStoredPacksAnswerIsCheckedAgainstInstalled(t *testing.T) {
	for _, c := range []struct{ stored, bad, ms string }{
		{"marketing", "marketing", "M10"},
		{"sdlc, marketing", "marketing", "M10"},
		{"Trading, sdlc", "trading", "M8"},
		{"sdlc\ncrypto", "crypto", "an unscheduled milestone"},
	} {
		s := NewState()
		s.Installed = []string{"sdlc"}
		s.Answers["packs"] = c.stored
		if q := s.Next(); q == nil || q.ID != "packs" {
			t.Fatalf("%q: next = %v", c.stored, q)
		}
		want := "PACK_NOT_AVAILABLE: packs: " + c.bad + " is not installed (planned for " + c.ms + "); installed: sdlc"
		if err := s.CheckPacks(); err == nil || err.Error() != want {
			t.Fatalf("%q: %v, want %s", c.stored, err, want)
		}
	}
	s := NewState()
	s.Installed = []string{"sdlc"}
	for _, stored := range []string{"sdlc", "SDLC", " sdlc , SDLC"} {
		s.Answers["packs"] = stored
		if q := s.Next(); s.CheckPacks() != nil || q == nil || q.ID != "goals" {
			t.Fatalf("%q: an installed pack is an answer: next = %v, check = %v", stored, q, s.CheckPacks())
		}
	}
	s.Installed = []string{}
	if err := s.CheckPacks(); err == nil || !strings.HasSuffix(err.Error(), "installed: none") {
		t.Fatalf("no pack installed: %v", err)
	}
}

// A packs answer stored as typed ("SDLC", what an efk before the canonical form wrote) still names
// the sdlc pack: its questions are asked, instead of being looked up under the wrong case and skipped.
func TestStoredCaseVariantPackStillAsksItsQuestions(t *testing.T) {
	s := NewState()
	s.Answers = map[string]string{"packs": "SDLC", "goals": "g", "constraints": "none", "never": "x", "metrics": "m", "cadence": "daily", "harness": ""}
	if q := s.Next(); q == nil || q.ID != "sdlc.repo" {
		t.Fatalf("next = %v, want the first sdlc question", q)
	}
	if in := s.Intent(); !slices.Equal(in.Packs, []string{"sdlc"}) {
		t.Fatalf("%+v", in)
	}
}

// Next offers only installed packs as the packs question's choices; the graph itself keeps the
// YAML's list, so an uninstalled pack is still PACK_NOT_AVAILABLE (not "not one of"), and the
// embedded set is never edited.
func TestNextOffersOnlyInstalledPacks(t *testing.T) {
	all := []string{"sdlc", "trading", "marketing"}
	for _, c := range []struct {
		installed []string
		want      []string
	}{
		{nil, all},
		{[]string{"sdlc"}, []string{"sdlc"}},
		{[]string{"marketing", "sdlc"}, []string{"sdlc", "marketing"}},
		{[]string{}, nil},
	} {
		s := NewState()
		s.Installed = c.installed
		q := s.Next()
		if q == nil || q.ID != "packs" || !slices.Equal(q.Choices, c.want) {
			t.Fatalf("installed %v: next = %+v, want choices %v", c.installed, q, c.want)
		}
	}
	s := NewState()
	s.Installed = []string{"sdlc"}
	for _, q := range s.Questions() {
		if q.ID == "packs" && !slices.Equal(q.Choices, all) {
			t.Fatalf("the graph's packs choices are %v", q.Choices)
		}
		if q.ID == "harness" && len(q.Choices) != 5 {
			t.Fatalf("harness choices %v", q.Choices)
		}
	}
	if code(s.Answer("packs", "marketing")) != "PACK_NOT_AVAILABLE" {
		t.Fatal("an uninstalled pack is still refused as not available")
	}
	if got := NewState().Next().Choices; !slices.Equal(got, all) {
		t.Fatalf("the embedded choices were edited: %v", got)
	}
}

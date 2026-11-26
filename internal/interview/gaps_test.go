package interview

import (
	"errors"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func ids(qs []Question) []string {
	var out []string
	for _, q := range qs {
		out = append(out, q.ID)
	}
	return out
}

func openGap(s *State, id string) string { return OpenGap(s, id) }

func mustYAML(t *testing.T, v any) []byte {
	b, err := yaml.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestWorkflowGaps(t *testing.T) {
	s := NewState()
	f := false
	w := Workflow{ID: "scan", Name: "Scan", Trigger: "daily", DoneWhen: "list", Steps: []Step{
		{Do: "pull movers"},
		{Do: "pick five", Inputs: []string{"movers"}, Outputs: []string{"shortlist"}, HumanDecides: &f},
	}}
	if err := s.PutWorkflow(w); err != nil {
		t.Fatal(err)
	}
	got := ids(s.workflowGaps())
	want := []string{"wf.scan.1.inputs", "wf.scan.1.outputs", "wf.scan.1.who", "wf.scan.checked_by", "wf.scan.ships_to", "wf.scan.example", "wf.scan.schedule"}
	if len(got) != len(want) {
		t.Fatalf("%v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%v", got)
		}
	}
	full := w
	full.Steps = []Step{w.Steps[1]}
	full.CheckedBy, full.ShipsTo, full.Examples, full.Schedule = "me", "notes", []string{"monday"}, "0 9 * * 1"
	_ = s.PutWorkflow(full)
	if g := s.workflowGaps(); len(g) != 0 {
		t.Fatalf("complete workflow has gaps %v", ids(g))
	}
}

func TestWorkflowGapAnswersFold(t *testing.T) {
	s := NewState()
	s.Answers["packs"] = "sdlc"
	_ = s.PutWorkflow(Workflow{ID: "scan", Name: "Scan", Trigger: "daily", DoneWhen: "list", Steps: []Step{{Do: "pull movers"}}})
	for id, a := range map[string]string{"wf.scan.1.inputs": "watchlist.csv, finviz", "wf.scan.1.outputs": "none",
		"wf.scan.1.who": "EFK", "wf.scan.checked_by": "me", "wf.scan.ships_to": "none", "wf.scan.example": "Mon: 40 movers -> 5", "wf.scan.schedule": "none"} {
		if err := s.Answer(id, a); err != nil {
			t.Fatal(id, err)
		}
	}
	w := s.Intent().Workflows[0]
	st := w.Steps[0]
	if len(st.Inputs) != 2 || st.Outputs != nil || st.HumanDecides == nil || *st.HumanDecides || w.CheckedBy != "me" || w.ShipsTo != "" || w.Examples[0] != "Mon: 40 movers -> 5" {
		t.Fatalf("%+v", w)
	}
	if id := openGap(s, "scan"); id != "" {
		t.Fatalf("still asking %s", id)
	}
	if s.Workflows[0].Steps[0].Inputs != nil {
		t.Fatal("recorded workflow mutated; fold must work on a copy")
	}
	if code(s.Answer("wf.scan.1.who", "maybe")) != "INTERVIEW_ANSWER_INVALID" {
		t.Fatal("choices not enforced")
	}
	long := strings.Repeat("x", 121)
	if code(s.Answer("wf.scan.checked_by", long)) != "WORKFLOW_INVALID" || s.Answers["wf.scan.checked_by"] != "me" {
		t.Fatal("over-long answer accepted or state changed")
	}
	if _, err := ParseIntent(mustYAML(t, s.Intent())); err != nil {
		t.Fatal(err)
	}
}

func TestWorkflowFollowUps(t *testing.T) {
	s := NewState()
	s.Answers["packs"] = "sdlc"
	_ = s.PutWorkflow(Workflow{ID: "scan", Name: "Scan", Trigger: "daily", DoneWhen: "list", Steps: []Step{{Do: "pull"}}})
	if s.Unprobed() != "scan" {
		t.Fatal("new workflow must be unprobed")
	}
	if _, err := ParseWorkflowClarify([]byte(`{"questions":[]}`), s, "nope"); code(err) != "INTERVIEW_CLARIFY_INVALID" {
		t.Fatal("unknown workflow accepted")
	}
	qs, err := ParseWorkflowClarify([]byte(`{"questions":[{"text":"What if Finviz is down?","why":"failure"}]}`), s, "scan")
	if err != nil || len(qs) != 1 || qs[0].ID != "wf.scan.ask.1" || qs[0].Field != "workflow:scan" {
		t.Fatalf("%v %+v", err, qs)
	}
	s.AddExtra(qs)
	s.MarkProbed("scan")
	if s.Unprobed() != "" {
		t.Fatal("probed workflow still unprobed")
	}
	// duplicate + new, then another new: ids stay distinct
	qs, _ = ParseWorkflowClarify([]byte(`{"questions":[{"text":"What if Finviz is down?","why":"x"},{"text":"How many movers?","why":"x"}]}`), s, "scan")
	s.AddExtra(qs)
	qs, _ = ParseWorkflowClarify([]byte(`{"questions":[{"text":"Which account?","why":"x"}]}`), s, "scan")
	s.AddExtra(qs)
	var got []string
	for _, q := range s.Extra {
		got = append(got, q.ID)
	}
	if strings.Join(got, ",") != "wf.scan.ask.1,wf.scan.ask.2,wf.scan.ask.3" {
		t.Fatalf("%v", got)
	}
	s.Extra = s.Extra[:1]
	if err := s.Answer("wf.scan.ask.1", "use Yahoo"); err != nil {
		t.Fatal(err)
	}
	_ = s.PutWorkflow(Workflow{ID: "trade", Name: "Trade", Trigger: "on signal", DoneWhen: "order", Steps: []Step{{Do: "size"}}})
	q2, _ := ParseWorkflowClarify([]byte(`{"questions":[{"text":"What if Finviz is down?","why":"failure"}]}`), s, "trade")
	if s.AddExtra(q2) != 1 {
		t.Fatal("cross-workflow question deduped")
	}
	if err := s.Answer(q2[0].ID, "none"); err != nil {
		t.Fatal(err)
	}
	in := s.Intent()
	if len(in.Workflows[0].Clarifications) != 1 || in.Workflows[0].Clarifications[0] != "What if Finviz is down? → use Yahoo" ||
		in.Workflows[1].Clarifications[0] != "What if Finviz is down? → none" || len(in.Clarifications) != 0 {
		t.Fatalf("%+v", in)
	}
	_ = s.PutWorkflow(Workflow{ID: "scan", Name: "Scan v2", Trigger: "daily", DoneWhen: "list", Steps: []Step{{Do: "pull"}}})
	if _, err := ParseIntent(mustYAML(t, in)); err != nil {
		t.Fatal(err)
	}
	for k := range s.Answers {
		if strings.HasPrefix(k, "wf.scan.") {
			t.Fatalf("re-record kept answer %s", k)
		}
	}
	for _, q := range s.Extra {
		if q.Field == "workflow:scan" {
			t.Fatalf("re-record kept follow-up %s", q.ID)
		}
	}
	if s.Unprobed() != "scan" || openGap(s, "scan") != "wf.scan.1.inputs" {
		t.Fatal("re-recorded workflow must be asked again")
	}
	if _, ok := s.Answers[q2[0].ID]; !ok {
		t.Fatal("reset of scan touched trade")
	}
	_ = s.Answer("wf.scan.checked_by", "me")
	_ = s.PutWorkflow(Workflow{ID: "scan", Name: "Scan v2", Trigger: "daily", DoneWhen: "list", Steps: []Step{{Do: "pull"}}})
	if s.Answers["wf.scan.checked_by"] != "me" {
		t.Fatal("identical re-record wiped answers")
	}
}

// scheduleGap is workflow scan's schedule question, or nil when it is not asked.
func scheduleGap(s *State) *Question {
	for _, q := range s.workflowGaps() {
		if q.ID == "wf.scan.schedule" {
			return &q
		}
	}
	return nil
}

// AC-1, AC-4: the schedule question is optional, comes after the example, and is asked only while
// step 1 is not the human's; its answer folds into schedule and, when it names a zone, timezone
// (AC-2); a bad answer is refused with the schedule package's message and not stored (AC-3).
func TestWorkflowScheduleGap(t *testing.T) {
	me := true
	scan := Workflow{ID: "scan", Name: "Scan", Trigger: "weekdays 08:30 New York time", DoneWhen: "list", Steps: []Step{{Do: "pull movers"}}}
	s := NewState()
	if err := s.PutWorkflow(scan); err != nil {
		t.Fatal(err)
	}
	got := ids(s.workflowGaps())
	q := scheduleGap(s)
	if q == nil || got[len(got)-1] != "wf.scan.schedule" || got[len(got)-2] != "wf.scan.example" || !q.Optional || q.Kind != "text" ||
		!strings.HasPrefix(q.Text, `Should EFK start "Scan" on its own on a schedule? Give a 5-field cron (minute hour day month weekday)`) ||
		!strings.Contains(q.Text, `"30 8 * * 1-5 America/New_York"`) || !strings.Contains(q.Text, `efk routine preview --schedule "<cron>" --timezone <zone>`) ||
		!strings.HasSuffix(q.Text, "Answer 'none' if you start it yourself.") {
		t.Fatalf("%v %+v", got, q)
	}
	mine := scan
	mine.Steps = []Step{{Do: "pull movers", HumanDecides: &me}}
	s2 := NewState()
	if err := s2.PutWorkflow(mine); err != nil {
		t.Fatal(err)
	}
	if scheduleGap(s2) != nil {
		t.Fatal("asked although step 1 is recorded as the human's")
	}
	if err := s.Answer("wf.scan.1.who", "Me"); err != nil {
		t.Fatal(err)
	}
	if scheduleGap(s) != nil {
		t.Fatal("asked after step 1 was answered me")
	}
	if err := s.Answer("wf.scan.1.who", "efk"); err != nil {
		t.Fatal(err)
	}
	if scheduleGap(s) == nil {
		t.Fatal("not asked after step 1 became EFK's again")
	}
	for _, c := range []struct{ answer, schedule, zone string }{
		{" 30  8 * * 1-5 ", "30 8 * * 1-5", ""},
		{"30 8 * * 1-5 America/New_York", "30 8 * * 1-5", "America/New_York"},
		{"none", "", ""},
		{"", "", ""},
	} {
		if err := s.Answer("wf.scan.schedule", c.answer); err != nil {
			t.Fatalf("%q: %v", c.answer, err)
		}
		if w := s.Intent().Workflows[0]; w.Schedule != c.schedule || w.Timezone != c.zone {
			t.Fatalf("%q: %+v", c.answer, w)
		}
	}
	// "none" leaves a recorded zone alone (ignored while there is no schedule).
	zoned := scan
	zoned.Timezone = "Europe/Paris"
	s3 := NewState()
	if err := s3.PutWorkflow(zoned); err != nil {
		t.Fatal(err)
	}
	if err := s3.Answer("wf.scan.schedule", "none"); err != nil {
		t.Fatal(err)
	}
	if w := s3.Intent().Workflows[0]; w.Schedule != "" || w.Timezone != "Europe/Paris" {
		t.Fatalf("%+v", w)
	}
	if err := s.Answer("wf.scan.schedule", "30 8 * * 1-5 America/New_York"); err != nil {
		t.Fatal(err)
	}
	for answer, want := range map[string]string{
		"every weekday":                   `scan: schedule: cron "every weekday" has 2 fields, want 5`,
		"30 8 * * 1-5 Mars/Base":          `scan: timezone: timezone "Mars/Base": not an IANA zone name`,
		"30 8 * * 1-5 America/New_York x": "scan: schedule: ",
	} {
		err := s.Answer("wf.scan.schedule", answer)
		var e *efkerr.Error
		if !errors.As(err, &e) || e.Code != "WORKFLOW_INVALID" || !strings.HasPrefix(e.Message, want) || strings.Contains(e.Message, "SCHEDULE_INVALID") {
			t.Errorf("%q: %v", answer, err)
		}
		if s.Answers["wf.scan.schedule"] != "30 8 * * 1-5 America/New_York" {
			t.Errorf("%q: stored %q", answer, s.Answers["wf.scan.schedule"])
		}
	}
}

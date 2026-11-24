package interview

import (
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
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
	want := []string{"wf.scan.1.inputs", "wf.scan.1.outputs", "wf.scan.1.who", "wf.scan.checked_by", "wf.scan.ships_to", "wf.scan.example"}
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
	full.CheckedBy, full.ShipsTo, full.Examples = "me", "notes", []string{"monday"}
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
		"wf.scan.1.who": "EFK", "wf.scan.checked_by": "me", "wf.scan.ships_to": "none", "wf.scan.example": "Mon: 40 movers -> 5"} {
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

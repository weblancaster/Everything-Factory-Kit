package interview

import "testing"

func validWF() Workflow {
	return Workflow{ID: "morning-watchlist", Name: "Morning watchlist scan", Trigger: "Every trading day at 08:30 ET",
		Steps: []Step{{Do: "Pull pre-market movers"}}, DoneWhen: "Shortlist of 5 tickers"}
}

func TestValidateWorkflow(t *testing.T) {
	if err := ValidateWorkflow(validWF()); err != nil {
		t.Fatal(err)
	}
	bad := map[string]func(*Workflow){
		"id upper":   func(w *Workflow) { w.ID = "Morning" },
		"id empty":   func(w *Workflow) { w.ID = "" },
		"no name":    func(w *Workflow) { w.Name = " " },
		"no trigger": func(w *Workflow) { w.Trigger = "" },
		"no done":    func(w *Workflow) { w.DoneWhen = "" },
		"no steps":   func(w *Workflow) { w.Steps = nil },
		"empty do":   func(w *Workflow) { w.Steps = []Step{{Do: ""}} },
		"21 steps": func(w *Workflow) {
			w.Steps = make([]Step, 21)
			for i := range w.Steps {
				w.Steps[i].Do = "x"
			}
		},
		"long do":       func(w *Workflow) { w.Steps[0].Do = string(make([]byte, 201)) },
		"6 examples":    func(w *Workflow) { w.Examples = []string{"a", "b", "c", "d", "e", "f"} },
		"blank example": func(w *Workflow) { w.Examples = []string{" "} },
		"blank input":   func(w *Workflow) { w.Steps[0].Inputs = []string{""} },
		"long tool":     func(w *Workflow) { w.Steps[0].Tool = string(make([]byte, 121)) },
		"long ships":    func(w *Workflow) { w.ShipsTo = string(make([]byte, 121)) },
	}
	for name, mut := range bad {
		w := validWF()
		w.Steps = append([]Step(nil), w.Steps...)
		mut(&w)
		if code(ValidateWorkflow(w)) != "WORKFLOW_INVALID" {
			t.Errorf("%s: want WORKFLOW_INVALID", name)
		}
	}
}

func TestStateWorkflows(t *testing.T) {
	s := NewState()
	w := validWF()
	if err := s.PutWorkflow(w); err != nil {
		t.Fatal(err)
	}
	w.Name = "Renamed"
	_ = s.PutWorkflow(w) // same id replaces
	if len(s.Workflows) != 1 || s.Intent().Workflows[0].Name != "Renamed" {
		t.Fatalf("%+v", s.Workflows)
	}
	if code(s.PutWorkflow(Workflow{ID: "BAD"})) != "WORKFLOW_INVALID" {
		t.Fatal("invalid accepted")
	}
}

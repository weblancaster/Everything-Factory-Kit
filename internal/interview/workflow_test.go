package interview

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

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

func TestAtMostTenWorkflows(t *testing.T) {
	s := NewState()
	for i := 0; i < 10; i++ {
		w := validWF()
		w.ID = fmt.Sprintf("wf-%d", i)
		if err := s.PutWorkflow(w); err != nil {
			t.Fatal(i, err)
		}
	}
	w := validWF()
	w.ID = "one-too-many"
	err := s.PutWorkflow(w)
	if code(err) != "WORKFLOW_INVALID" || !strings.Contains(err.Error(), "max 10") {
		t.Fatal(err)
	}
	w.ID = "wf-3"
	w.Name = "Replaced"
	if err := s.PutWorkflow(w); err != nil || len(s.Workflows) != 10 {
		t.Fatal(err, len(s.Workflows))
	}
}

// Schedule and timezone are checked whenever set, with the schedule package's message (no second
// code inside it); a zone without a schedule is accepted and ignored until a schedule is set.
func TestValidateWorkflowSchedule(t *testing.T) {
	w := validWF()
	w.Schedule, w.Timezone = "30 8 * * 1-5", "America/New_York"
	if err := ValidateWorkflow(w); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ schedule, zone, want string }{
		{"every weekday", "", `morning-watchlist: schedule: cron "every weekday" has 2 fields, want 5`},
		{"61 8 * * *", "", "morning-watchlist: schedule: "},
		{"30 8 * * 1-5", "Mars/Base", `morning-watchlist: timezone: timezone "Mars/Base": not an IANA zone name`},
		{"30 8 * * 1-5", "Local", `morning-watchlist: timezone: timezone "Local": use an IANA name`},
		{"", "Mars/Base", "morning-watchlist: timezone: "},
	} {
		w := validWF()
		w.Schedule, w.Timezone = c.schedule, c.zone
		err := ValidateWorkflow(w)
		var e *efkerr.Error
		if !errors.As(err, &e) || e.Code != "WORKFLOW_INVALID" || !strings.HasPrefix(e.Message, c.want) || strings.Contains(e.Message, "SCHEDULE_INVALID") {
			t.Errorf("%+v: %v", c, err)
		}
	}
	w = validWF()
	w.Timezone = "Europe/Paris"
	if err := ValidateWorkflow(w); err != nil {
		t.Fatalf("zone without schedule: %v", err)
	}
}

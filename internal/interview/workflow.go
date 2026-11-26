package interview

import (
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/schedule"
)

// Step is one thing the user does inside a workflow.
type Step struct {
	Do           string   `yaml:"do" json:"do"`
	Inputs       []string `yaml:"inputs,omitempty" json:"inputs,omitempty"`
	Outputs      []string `yaml:"outputs,omitempty" json:"outputs,omitempty"`
	Tool         string   `yaml:"tool,omitempty" json:"tool,omitempty"`
	HumanDecides *bool    `yaml:"human_decides,omitempty" json:"human_decides,omitempty"`
}

// Workflow is one of the user's own workflows, recorded in the intent.
type Workflow struct {
	ID        string   `yaml:"id" json:"id"`
	Name      string   `yaml:"name" json:"name"`
	Trigger   string   `yaml:"trigger" json:"trigger"`
	Schedule  string   `yaml:"schedule,omitempty" json:"schedule,omitempty"` // 5-field cron; efk init compiles a routine draft
	Timezone  string   `yaml:"timezone,omitempty" json:"timezone,omitempty"` // IANA zone of Schedule (default: init's machine)
	Steps     []Step   `yaml:"steps" json:"steps"`
	CheckedBy string   `yaml:"checked_by,omitempty" json:"checked_by,omitempty"`
	DoneWhen  string   `yaml:"done_when" json:"done_when"`
	ShipsTo   string   `yaml:"ships_to,omitempty" json:"ships_to,omitempty"`
	Examples  []string `yaml:"examples,omitempty" json:"examples,omitempty"`
	// Clarifications are "<question> → <answer>" follow-ups; filled by folding, never by a workflow file.
	Clarifications []string `yaml:"clarifications,omitempty" json:"clarifications,omitempty"`
}

var workflowID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,47}$`)

// ValidateWorkflow checks structure only; completeness of the user's description is plan 2.
func ValidateWorkflow(w Workflow) error {
	bad := func(msg string) error { return efkerr.New("WORKFLOW_INVALID", w.ID+": "+msg) }
	req := func(v string, max int) bool {
		v = strings.TrimSpace(v)
		return v != "" && utf8.RuneCountInString(v) <= max
	}
	opt := func(v string, max int) bool { return utf8.RuneCountInString(v) <= max }
	switch {
	case !workflowID.MatchString(w.ID):
		return bad("id must match " + workflowID.String())
	case !req(w.Name, 120):
		return bad("name is required (≤120 chars)")
	case !req(w.Trigger, 200):
		return bad("trigger is required (≤200 chars)")
	case !req(w.DoneWhen, 300):
		return bad("done_when is required (≤300 chars)")
	case len(w.Steps) == 0 || len(w.Steps) > 20:
		return bad("needs 1–20 steps")
	case len(w.Examples) > 5:
		return bad("at most 5 examples")
	case !opt(w.CheckedBy, 120) || !opt(w.ShipsTo, 120):
		return bad("checked_by and ships_to are ≤120 chars")
	case len(w.Clarifications) > 20:
		return bad("at most 20 clarifications")
	}
	if w.Schedule != "" {
		if _, err := schedule.Parse(w.Schedule); err != nil {
			return bad("schedule: " + message(err))
		}
	}
	if w.Timezone != "" {
		if _, err := schedule.ValidZone(w.Timezone); err != nil {
			return bad("timezone: " + message(err))
		}
	}
	for i, s := range w.Steps {
		if !req(s.Do, 200) || !opt(s.Tool, 120) {
			return bad(fmt.Sprintf("step %d: do is required (≤200 chars), tool ≤120", i+1))
		}
		for _, v := range append(append([]string{}, s.Inputs...), s.Outputs...) {
			if !req(v, 120) {
				return bad(fmt.Sprintf("step %d: inputs/outputs entries are 1–120 chars", i+1))
			}
		}
	}
	for _, c := range w.Clarifications {
		if !req(c, 1200) {
			return bad("clarifications are 1–1200 chars")
		}
	}
	for _, e := range w.Examples {
		if !req(e, 500) {
			return bad("examples are 1–500 chars")
		}
	}
	return nil
}

// message is err's text without its code, so a wrapped error does not carry two codes.
func message(err error) string {
	var e *efkerr.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return err.Error()
}

func validateWorkflows(ws []Workflow) error {
	seen := map[string]bool{}
	for _, w := range ws {
		if err := ValidateWorkflow(w); err != nil {
			return err
		}
		if seen[w.ID] {
			return efkerr.New("WORKFLOW_INVALID", "duplicate workflow id "+w.ID)
		}
		seen[w.ID] = true
	}
	return nil
}

// PutWorkflow validates w and stores it, replacing any workflow with the same id (order kept).
func (s *State) PutWorkflow(w Workflow) error {
	if err := ValidateWorkflow(w); err != nil {
		return err
	}
	for i := range s.Workflows {
		if s.Workflows[i].ID == w.ID {
			if reflect.DeepEqual(s.Workflows[i], w) {
				return nil // harness retries must not wipe answers
			}
			s.resetWorkflow(w.ID)
			s.Workflows[i] = w
			return nil
		}
	}
	if len(s.Workflows) >= maxWorkflows {
		return efkerr.New("WORKFLOW_INVALID", "too many workflows (max 10)")
	}
	s.Workflows = append(s.Workflows, w)
	return nil
}

const maxWorkflows = 10

// resetWorkflow forgets everything asked about workflow id (gaps, follow-ups, probe pass).
func (s *State) resetWorkflow(id string) {
	s.Probed = slices.DeleteFunc(s.Probed, func(p string) bool { return p == id })
	s.Extra = slices.DeleteFunc(s.Extra, func(q Question) bool { return q.Field == "workflow:"+id })
	for k := range s.Answers {
		if strings.HasPrefix(k, "wf."+id+".") {
			delete(s.Answers, k)
		}
	}
}

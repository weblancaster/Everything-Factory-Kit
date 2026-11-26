package interview

import (
	"fmt"
	"slices"
	"strings"
)

// workflowGaps are deterministic questions for what each recorded workflow is missing. Computed
// from the workflow as recorded, so an answered gap stays in the graph and keeps folding.
func (s *State) workflowGaps() []Question {
	var out []Question
	for _, w := range s.Workflows {
		add := func(step int, slot, kind string, optional bool, choices []string, text string) {
			id := "wf." + w.ID + "." + slot
			if step > 0 {
				id = fmt.Sprintf("wf.%s.%d.%s", w.ID, step, slot)
			}
			out = append(out, Question{ID: id, Pack: "workflow", Kind: kind, Field: "workflow", Text: text,
				Optional: optional, Choices: choices, wf: w.ID, step: step, slot: slot})
		}
		for i, st := range w.Steps {
			n := i + 1
			if len(st.Inputs) == 0 {
				add(n, "inputs", "list", true, nil, fmt.Sprintf("In %q, step %d (%q): what does it start from (files, data, messages, a previous step's result)? Answer 'none' if nothing.", w.Name, n, st.Do))
			}
			if len(st.Outputs) == 0 {
				add(n, "outputs", "list", true, nil, fmt.Sprintf("In %q, step %d (%q): what does it produce? Answer 'none' if nothing you keep.", w.Name, n, st.Do))
			}
			if st.HumanDecides == nil {
				add(n, "who", "text", false, []string{"me", "efk"}, fmt.Sprintf("In %q, step %d (%q): once the factory runs, who does this step? Answer 'me' if you decide it yourself, or 'efk' if EFK should do it.", w.Name, n, st.Do))
			}
		}
		if w.CheckedBy == "" {
			add(0, "checked_by", "text", true, nil, fmt.Sprintf("Who or what checks %q before it counts as done? Answer 'none' if nobody does.", w.Name))
		}
		if w.ShipsTo == "" {
			add(0, "ships_to", "text", true, nil, fmt.Sprintf("Where does the result of %q go when it is done (an app, a person, a file, a channel)? Answer 'none' if it stays where it is.", w.Name))
		}
		if len(w.Examples) == 0 {
			add(0, "example", "text", true, nil, fmt.Sprintf("Describe one real, recent run of %q: what came in, what you did, what came out. Answer 'none' to skip.", w.Name))
		}
		if w.Schedule == "" && !s.stepOneMine(w) {
			add(0, "schedule", "text", true, nil, fmt.Sprintf(`Should EFK start %q on its own on a schedule? Give a 5-field cron (minute hour day month weekday), optionally followed by a time zone, e.g. "30 8 * * 1-5 America/New_York" for weekdays at 08:30 New York time; check it with efk routine preview --schedule "<cron>" --timezone <zone>. Answer 'none' if you start it yourself.`, w.Name))
		}
	}
	return out
}

// stepOneMine reports whether the human does step 1 of w: recorded human_decides: true, or the
// answer "me" to wf.<id>.1.who. EFK never starts such a workflow on a schedule.
func (s *State) stepOneMine(w Workflow) bool {
	if len(w.Steps) > 0 && w.Steps[0].HumanDecides != nil && *w.Steps[0].HumanDecides {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(s.Answers["wf."+w.ID+".1.who"]), "me")
}

// foldWorkflows returns deep copies of the recorded workflows with gap answers and follow-ups applied.
func (s *State) foldWorkflows() []Workflow {
	out := make([]Workflow, len(s.Workflows))
	idx := map[string]int{}
	for i, w := range s.Workflows {
		w.Steps = slices.Clone(w.Steps)
		w.Examples = slices.Clone(w.Examples)
		w.Clarifications = slices.Clone(w.Clarifications)
		out[i], idx[w.ID] = w, i
	}
	for _, q := range s.workflowGaps() {
		a, ok := s.Answers[q.ID]
		if !ok {
			continue
		}
		w := &out[idx[q.wf]]
		text := strings.TrimSpace(a)
		if strings.EqualFold(text, "none") {
			text = ""
		}
		switch q.slot {
		case "inputs":
			w.Steps[q.step-1].Inputs = splitList(a)
		case "outputs":
			w.Steps[q.step-1].Outputs = splitList(a)
		case "who":
			me := strings.EqualFold(text, "me")
			w.Steps[q.step-1].HumanDecides = &me
		case "checked_by":
			w.CheckedBy = text
		case "ships_to":
			w.ShipsTo = text
		case "example":
			if text != "" {
				w.Examples = []string{text}
			}
		case "schedule": // "<cron>" or "<cron> <zone>"; any other field count stays whole and fails validation
			switch f := strings.Fields(text); len(f) {
			case 0:
				w.Schedule = ""
			case 5:
				w.Schedule = strings.Join(f, " ")
			case 6:
				w.Schedule, w.Timezone = strings.Join(f[:5], " "), f[5]
			default:
				w.Schedule = text
			}
		}
	}
	for _, q := range s.Extra {
		id, ok := strings.CutPrefix(q.Field, "workflow:")
		a := strings.TrimSpace(s.Answers[q.ID])
		if i, known := idx[id]; ok && known && a != "" { // "none" is a real answer here
			out[i].Clarifications = append(out[i].Clarifications, q.Text+" → "+a)
		}
	}
	return out
}

// OpenGap is the first unanswered fixed gap question of workflow id, or "".
func OpenGap(s *State, id string) string {
	for _, q := range s.workflowGaps() {
		if _, ok := s.Answers[q.ID]; q.wf == id && !ok {
			return q.ID
		}
	}
	return ""
}

// Unprobed is the first recorded workflow with no follow-up pass yet, or "".
func (s *State) Unprobed() string {
	for _, w := range s.Workflows {
		if !slices.Contains(s.Probed, w.ID) {
			return w.ID
		}
	}
	return ""
}

// MarkProbed records that workflow id had a follow-up pass.
func (s *State) MarkProbed(id string) {
	if !slices.Contains(s.Probed, id) {
		s.Probed = append(s.Probed, id)
	}
}

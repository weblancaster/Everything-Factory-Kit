// Package interview is the deterministic question graph that turns a human's answers into an
// intent (goals, constraints, never-without-me list, success metrics, cadence, harnesses and the
// code-factory answers). The graph is data (questions/*.yaml: the generic set, then the sdlc set
// that holds the code-factory questions); the human's own harness drives it with
// `efk interview next --json` / `efk interview answer`. Nothing here calls a model: an LLM may
// only add *questions* (ParseClarify), never intent fields or config.
package interview

import (
	"embed"
	"fmt"
	"io/fs"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

//go:embed questions/*.yaml
var questionFS embed.FS

// Question is one node of the graph. Field names where the answer lands in the Intent:
// a top-level intent key, "pack.<key>" (Intent.Pack[<pack>][<key>]) or "clarifications".
type Question struct {
	ID       string   `yaml:"id" json:"id"`
	Pack     string   `yaml:"-" json:"pack"`
	Kind     string   `yaml:"kind" json:"kind"` // text | list
	Field    string   `yaml:"field" json:"field"`
	Text     string   `yaml:"text" json:"text"`
	Choices  []string `yaml:"choices,omitempty" json:"choices,omitempty"`
	Optional bool     `yaml:"optional,omitempty" json:"optional,omitempty"`
	Why      string   `yaml:"-" json:"why,omitempty"`

	// Routing for workflow gap questions; not serialised (gap questions are recomputed).
	wf   string // workflow id
	step int    // 1-based step, 0 = workflow-level
	slot string // inputs|outputs|who|checked_by|ships_to|example|schedule
}

// Set is one file of questions: "generic" is asked first, then every set in alwaysAsked.
type Set struct {
	Pack      string     `yaml:"pack"`
	Milestone string     `yaml:"milestone"`
	Questions []Question `yaml:"questions"`
}

var sets = func() map[string]Set {
	m, err := loadSets(questionFS)
	if err != nil {
		panic("interview: embedded questions: " + err.Error())
	}
	return m
}()

func loadSets(fsys fs.FS) (map[string]Set, error) {
	files, err := fs.Glob(fsys, "questions/*.yaml")
	if err != nil {
		return nil, err
	}
	out := map[string]Set{}
	seen := map[string]bool{}
	for _, f := range files {
		b, err := fs.ReadFile(fsys, f)
		if err != nil {
			return nil, err
		}
		var s Set
		if err := yaml.Unmarshal(b, &s); err != nil {
			return nil, fmt.Errorf("%s: %w", f, err)
		}
		for i := range s.Questions {
			q := &s.Questions[i]
			q.Pack = s.Pack
			if q.ID == "" || q.Text == "" || seen[q.ID] || (q.Kind != "text" && q.Kind != "list") {
				return nil, fmt.Errorf("%s: bad question %q", f, q.ID)
			}
			seen[q.ID] = true
		}
		out[s.Pack] = s
	}
	return out, nil
}

// Packs lists every pack with a question set (generic excluded), sorted.
func Packs() []string {
	var ps []string
	for p := range sets {
		if p != "generic" {
			ps = append(ps, p)
		}
	}
	sort.Strings(ps)
	return ps
}

// Milestone is the roadmap milestone that ships pack p ("" if unknown).
func Milestone(p string) string { return sets[p].Milestone }

// Intent is what the interview produces (.factory/intent.yaml). Packs is set only by an intent an
// older efk wrote: the interview no longer asks for a pack, and efk init derives it from the mode.
type Intent struct {
	Packs          []string                     `yaml:"packs,omitempty" json:"packs,omitempty"`
	Goals          []string                     `yaml:"goals" json:"goals"`
	Constraints    []string                     `yaml:"constraints,omitempty" json:"constraints,omitempty"`
	NeverWithoutMe []string                     `yaml:"never_without_me,omitempty" json:"never_without_me,omitempty"`
	SuccessMetrics []string                     `yaml:"success_metrics,omitempty" json:"success_metrics,omitempty"`
	Cadence        string                       `yaml:"cadence,omitempty" json:"cadence,omitempty"`
	Harnesses      []string                     `yaml:"harnesses,omitempty" json:"harnesses,omitempty"`
	Pack           map[string]map[string]string `yaml:"pack,omitempty" json:"pack,omitempty"`
	Clarifications []string                     `yaml:"clarifications,omitempty" json:"clarifications,omitempty"`
	Workflows      []Workflow                   `yaml:"workflows,omitempty" json:"workflows,omitempty"`
}

// ParseIntent decodes intent.yaml strictly (unknown keys are an error).
func ParseIntent(b []byte) (Intent, error) {
	var in Intent
	dec := yaml.NewDecoder(strings.NewReader(string(b)))
	dec.KnownFields(true)
	if err := dec.Decode(&in); err != nil {
		return in, efkerr.New("INTENT_INVALID", err.Error())
	}
	if err := validateWorkflows(in.Workflows); err != nil {
		return in, err
	}
	return in, nil
}

// State is an interview in progress (.factory/interview/state.json).
type State struct {
	Answers map[string]string `json:"answers"`
	// Extra holds questions added after the graph: LLM clarifications and the clarification loop.
	Extra []Question `json:"extra,omitempty"`
	// Workflows are the user's workflows recorded with `efk interview workflow`.
	Workflows []Workflow `json:"workflows,omitempty"`
	// Probed are workflow ids that had a follow-up pass.
	Probed []string `json:"probed,omitempty"`
	// IntentProbed is set once an intent-level follow-up pass was ingested (`clarify <file|->`
	// or `clarify --run`); optional, so `done` never requires it.
	IntentProbed bool `json:"intent_probed,omitempty"`
}

// NewState is an empty interview.
func NewState() *State { return &State{Answers: map[string]string{}} }

// alwaysAsked are the pack question sets every interview asks after the generic ones. The sdlc
// set holds the code-factory questions (repo, merge tier); efk init uses them in --mode code only.
var alwaysAsked = []string{"sdlc"}

// Questions is the full ordered graph for the answers so far: generic, then alwaysAsked, then the
// ambiguity rules that currently fire, then workflow gaps and extra questions. Deterministic.
func (s *State) Questions() []Question {
	qs := slices.Clone(sets["generic"].Questions)
	for _, p := range alwaysAsked {
		qs = append(qs, sets[p].Questions...)
	}
	qs = append(qs, s.ambiguities(qs)...)
	qs = append(qs, s.workflowGaps()...)
	return append(qs, s.Extra...)
}

// answered reports whether q has a recorded answer.
func (s *State) answered(q Question) bool {
	_, ok := s.Answers[q.ID]
	return ok
}

// Next returns the first unanswered question, or nil when the interview is done.
func (s *State) Next() *Question {
	for _, q := range s.Questions() {
		if !s.answered(q) {
			return &q
		}
	}
	return nil
}

// Answer records text for question id. The id must be in the current graph; required questions
// need a non-empty answer and choices are enforced.
func (s *State) Answer(id, text string) error {
	var q *Question
	for _, c := range s.Questions() {
		if c.ID == id {
			q = &c
			break
		}
	}
	if q == nil {
		return efkerr.New("INTERVIEW_QUESTION_UNKNOWN", "no question "+id+" in this interview")
	}
	text = strings.TrimSpace(text)
	vals := []string{text}
	if q.Kind == "list" {
		vals = splitList(text)
	} else if text == "" || strings.EqualFold(text, "none") {
		vals = nil
	}
	if len(vals) == 0 && !q.Optional {
		return efkerr.New("INTERVIEW_ANSWER_INVALID", id+" needs an answer")
	}
	for _, v := range vals {
		if len(q.Choices) > 0 && !slices.ContainsFunc(q.Choices, func(c string) bool { return strings.EqualFold(c, v) }) {
			return efkerr.New("INTERVIEW_ANSWER_INVALID", fmt.Sprintf("%s: %q is not one of %s", id, v, strings.Join(q.Choices, ", ")))
		}
	}
	if strings.HasPrefix(q.Field, "workflow:") && utf8.RuneCountInString(text) > 600 {
		return efkerr.New("INTERVIEW_ANSWER_INVALID", id+": answer is over 600 characters")
	}
	prev, had := s.Answers[id]
	s.Answers[id] = text
	if q.wf != "" || strings.HasPrefix(q.Field, "workflow:") {
		if err := validateWorkflows(s.foldWorkflows()); err != nil {
			if had {
				s.Answers[id] = prev
			} else {
				delete(s.Answers, id)
			}
			return err
		}
	}
	return nil
}

// splitList splits a multi-line answer on newlines only, and a single-line answer on commas
// and semicolons; "none" and blanks are dropped. Answer stores trimmed text, so only a stored
// trailing newline (market.Seed writes one) keeps a one-item list whose item has a comma whole.
func splitList(s string) []string {
	var out []string
	sep := func(r rune) bool { return r == '\n' || r == ',' || r == ';' }
	if strings.Contains(s, "\n") {
		sep = func(r rune) bool { return r == '\n' }
	}
	for _, f := range strings.FieldsFunc(s, sep) {
		f = strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(f), "-*• "))
		if f != "" && !strings.EqualFold(f, "none") {
			out = append(out, f)
		}
	}
	return out
}

// Intent folds the answers into an intent, in graph order (later answers to the same field
// append for lists and replace for text).
func (s *State) Intent() Intent {
	in := Intent{}
	for _, q := range s.Questions() {
		if !s.answered(q) {
			continue
		}
		set(&in, q, s.Answers[q.ID])
	}
	in.Workflows = s.foldWorkflows()
	return in
}

func set(in *Intent, q Question, a string) {
	list := splitList(a)
	if len(q.Choices) > 0 {
		for i, v := range list {
			for _, c := range q.Choices {
				if strings.EqualFold(c, v) {
					list[i] = c
				}
			}
		}
	}
	text := strings.TrimSpace(a)
	if strings.EqualFold(text, "none") {
		text = ""
	}
	for _, c := range q.Choices {
		if strings.EqualFold(c, text) {
			text = c
		}
	}
	switch f := q.Field; {
	case strings.HasPrefix(f, "workflow"):
		return
	case f == "goals":
		in.Goals = append(in.Goals, list...)
	case f == "constraints":
		in.Constraints = append(in.Constraints, list...)
	case f == "never_without_me":
		in.NeverWithoutMe = append(in.NeverWithoutMe, list...)
	case f == "success_metrics":
		in.SuccessMetrics = append(in.SuccessMetrics, list...)
	case f == "cadence":
		in.Cadence = text
	case f == "harnesses":
		in.Harnesses = appendNew(in.Harnesses, list...)
	case f == "clarifications":
		if text != "" {
			in.Clarifications = append(in.Clarifications, q.Text+" → "+text)
		}
	case strings.HasPrefix(f, "pack."):
		if text == "" {
			return
		}
		if in.Pack == nil {
			in.Pack = map[string]map[string]string{}
		}
		if in.Pack[q.Pack] == nil {
			in.Pack[q.Pack] = map[string]string{}
		}
		in.Pack[q.Pack][strings.TrimPrefix(f, "pack.")] = text
	}
}

func appendNew(xs []string, add ...string) []string {
	for _, a := range add {
		if !slices.Contains(xs, a) {
			xs = append(xs, a)
		}
	}
	return xs
}

// Done reports whether every question in the graph has an answer.
func (s *State) Done() bool { return s.Next() == nil }

// PlanningHint tells the user which built-in skill plans their factory and which intent fields
// are empty. Planners read the intent; every empty field is a decision they must guess.
type PlanningHint struct {
	Skill string   `json:"skill"`
	Gaps  []string `json:"gaps"`
}

// PlanningGaps names, in a fixed order, the plan-shaping intent fields left empty. nil when none.
func PlanningGaps(in Intent) []string {
	var gaps []string
	for _, f := range []struct {
		name  string
		empty bool
	}{
		{"constraints", len(in.Constraints) == 0},
		{"never_without_me", len(in.NeverWithoutMe) == 0},
		{"success_metrics", len(in.SuccessMetrics) == 0},
		{"cadence", in.Cadence == ""},
	} {
		if f.empty {
			gaps = append(gaps, f.name)
		}
	}
	return gaps
}

// PlanningHintFor is the planning hint for in; Gaps is [] (never nil) so JSON shows a list.
func PlanningHintFor(in Intent) PlanningHint {
	g := PlanningGaps(in)
	if g == nil {
		g = []string{}
	}
	return PlanningHint{Skill: "efk-plan", Gaps: g}
}

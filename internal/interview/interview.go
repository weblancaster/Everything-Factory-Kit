// Package interview is the deterministic question graph that turns a human's answers into an
// intent (goals, constraints, never-without-me list, success metrics, cadence, pack answers).
// The graph is data (questions/*.yaml, one file per pack); the human's own harness drives it with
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

// Set is the question set of one pack ("generic" is asked first, always).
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

// Intent is what the interview produces (.factory/intent.yaml).
type Intent struct {
	Packs          []string                     `yaml:"packs" json:"packs"`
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
	if len(in.Packs) == 0 {
		return in, efkerr.New("INTENT_INVALID", "intent names no packs")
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
	// Installed lists the packs this efk can compile (compile.Env.Installed). When non-nil,
	// Answer refuses a packs answer naming any other pack (PACK_NOT_AVAILABLE), so the choice
	// fails on question 1 instead of at efk init; a stored packs answer that names one is not an
	// answer (Next asks the question again, CheckPacks refuses it); and Next lists only these
	// packs as the question's choices. Nil skips every check. Never persisted.
	Installed []string `json:"-"`
}

// NewState is an empty interview.
func NewState() *State { return &State{Answers: map[string]string{}} }

// Questions is the full ordered graph for the answers so far: generic, then each chosen pack's
// set, then the ambiguity rules that currently fire, then extra questions. Deterministic.
func (s *State) Questions() []Question {
	qs := slices.Clone(sets["generic"].Questions)
	for _, p := range s.packs() {
		qs = append(qs, sets[p].Questions...)
	}
	qs = append(qs, s.ambiguities(qs)...)
	qs = append(qs, s.workflowGaps()...)
	return append(qs, s.Extra...)
}

// packs are the packs the packs answer chooses, each spelled as the packs question spells it and
// named once. With Installed set, an uninstalled pack adds no questions: it is asked about again
// (see answered), not interviewed for.
func (s *State) packs() []string {
	q := packQuestion()
	ps := canonical(q.Choices, splitList(s.Answers[q.ID]))
	if s.Installed != nil {
		ps = slices.DeleteFunc(ps, func(p string) bool { return !slices.Contains(s.Installed, p) })
	}
	return ps
}

// packQuestion is the question of the generic set that chooses the packs (field "packs").
func packQuestion() Question {
	for _, q := range sets["generic"].Questions {
		if q.Field == "packs" {
			return q
		}
	}
	return Question{}
}

// canonical maps each of vals to the choice it matches without regard to case (itself when none
// does) and drops repeats, keeping the order of first appearance.
func canonical(choices, vals []string) []string {
	out := make([]string, 0, len(vals))
	for _, v := range vals {
		if i := slices.IndexFunc(choices, func(c string) bool { return strings.EqualFold(c, v) }); i >= 0 {
			v = choices[i]
		}
		if !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	return out
}

// answered reports whether q has an answer that counts: one is recorded and, for the packs
// question, it names only installed packs. A stored packs answer outside Installed (an older efk
// accepted any offered pack) is not one, so the question comes up again and the new answer
// replaces it.
func (s *State) answered(q Question) bool {
	_, ok := s.Answers[q.ID]
	return ok && (q.Field != "packs" || s.storedPacksErr(q) == nil)
}

// Next returns the first unanswered question, or nil when the interview is done. The packs
// question is returned with only the installed packs as its choices (Installed nil: all), so a
// harness or wizard cannot offer a pack init would refuse. Questions keeps the full list, so
// naming an uninstalled pack is still PACK_NOT_AVAILABLE rather than "not one of".
func (s *State) Next() *Question {
	for _, q := range s.Questions() {
		if !s.answered(q) {
			if q.Field == "packs" && s.Installed != nil {
				q.Choices = slices.DeleteFunc(slices.Clone(q.Choices), func(c string) bool { return !slices.Contains(s.Installed, c) })
			}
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
	if q.Field == "packs" {
		// The graph looks a pack's questions up by name: keep each pack as the question spells it, once.
		vals = canonical(q.Choices, vals)
		text = strings.Join(vals, ", ")
	}
	if err := s.checkInstalled(*q, vals); err != nil {
		return err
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

// checkInstalled refuses a packs answer, vals spelled as the question spells them, that names a
// pack outside s.Installed (nil: no check). Compile enforces the same rule at init; this makes the
// interview fail first, with nothing recorded, so the human can answer again.
func (s *State) checkInstalled(q Question, vals []string) error {
	if q.Field != "packs" || s.Installed == nil {
		return nil
	}
	installed := strings.Join(s.Installed, ", ")
	if installed == "" {
		installed = "none"
	}
	for _, p := range vals {
		if slices.Contains(s.Installed, p) {
			continue
		}
		ms := Milestone(p)
		if ms == "" {
			ms = "an unscheduled milestone"
		}
		return efkerr.New("PACK_NOT_AVAILABLE", fmt.Sprintf("%s: %s is not installed (planned for %s); installed: %s", q.ID, p, ms, installed))
	}
	return nil
}

// CheckPacks refuses a stored packs answer that names a pack outside Installed, with the error
// Answer gives for it (PACK_NOT_AVAILABLE). `done` uses it to tell an interview that took a pack
// this efk cannot compile from a finished one. Nil when packs was not answered or Installed is nil.
func (s *State) CheckPacks() error { return s.storedPacksErr(packQuestion()) }

// storedPacksErr is checkInstalled for the answer stored under the packs question q (none: nil).
func (s *State) storedPacksErr(q Question) error {
	return s.checkInstalled(q, canonical(q.Choices, splitList(s.Answers[q.ID])))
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
	case f == "packs":
		in.Packs = appendNew(in.Packs, list...)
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

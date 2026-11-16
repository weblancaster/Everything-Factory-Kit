package interview

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

var cadenceWords = []string{"continuously", "hourly", "daily", "weekly", "monthly", "on request"}

// ambiguities are the deterministic rules. Each fires only once the question that feeds it has
// been answered, and stays in the graph once answered (so its answer keeps folding in):
//   - no success metric → ask for one (required)
//   - empty never-without-me list → ask again, "none" accepted as an explicit answer
//   - cadence naming two or more schedules → ask to pick one
func (s *State) ambiguities(graph []Question) []Question {
	answered := func(id string) bool { _, ok := s.Answers[id]; return ok }
	has := func(id string) bool {
		for _, q := range graph {
			if q.ID == id {
				return true
			}
		}
		return false
	}
	var out []Question
	if answered("amb.metrics") || has("metrics") && answered("metrics") && len(splitList(s.Answers["metrics"])) == 0 {
		out = append(out, Question{ID: "amb.metrics", Pack: "generic", Kind: "list", Field: "success_metrics",
			Text: "You named no success metric. What one number or observable result would tell you this factory is working?"})
	}
	if answered("amb.never") || has("never") && answered("never") && len(splitList(s.Answers["never"])) == 0 {
		out = append(out, Question{ID: "amb.never", Pack: "generic", Kind: "list", Field: "never_without_me", Optional: true,
			Text: "Nothing needs your yes? EFK still asks before merges, posts and trades by default. Name anything else it must never do without you, or answer 'none' to confirm."})
	}
	if answered("amb.cadence") || answered("cadence") && len(matchedCadences(s.Answers["cadence"])) > 1 {
		out = append(out, Question{ID: "amb.cadence", Pack: "generic", Kind: "text", Field: "cadence", Choices: cadenceWords,
			Text: fmt.Sprintf("Your cadence names more than one schedule (%s). Which one?", strings.Join(matchedCadences(s.Answers["cadence"]), ", "))})
	}
	return out
}

func matchedCadences(s string) []string {
	var out []string
	for _, w := range cadenceWords {
		if strings.Contains(strings.ToLower(s), w) {
			out = append(out, w)
		}
	}
	return out
}

// MaxClarify caps how many questions one LLM pass may add.
const MaxClarify = 5

// ParseClarify validates the output of a planner-LLM ambiguity pass. The ONLY accepted shape is
// {"questions":[{"text":"...","why":"..."}]}; any other key anywhere (config, roles, intent
// fields, answers) is refused, so a model can add questions but can never write config or intent.
// Questions get ids llm.<n> continuing after existing extras; answers land in Intent.Clarifications.
func ParseClarify(b []byte, s *State) ([]Question, error) {
	var out struct {
		Questions []struct {
			Text string `json:"text"`
			Why  string `json:"why"`
		} `json:"questions"`
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&out); err != nil {
		return nil, efkerr.New("INTERVIEW_CLARIFY_INVALID", "clarify output may only be {\"questions\":[{\"text\",\"why\"}]}: "+err.Error())
	}
	if dec.More() {
		return nil, efkerr.New("INTERVIEW_CLARIFY_INVALID", "trailing data after the questions object")
	}
	if len(out.Questions) > MaxClarify {
		return nil, efkerr.New("INTERVIEW_CLARIFY_INVALID", fmt.Sprintf("%d questions; at most %d per pass", len(out.Questions), MaxClarify))
	}
	n := 0
	for _, q := range s.Extra {
		if strings.HasPrefix(q.ID, "llm.") {
			n++
		}
	}
	var qs []Question
	for _, q := range out.Questions {
		t := strings.TrimSpace(q.Text)
		if t == "" || len(t) > 500 || !strings.HasSuffix(t, "?") {
			return nil, efkerr.New("INTERVIEW_CLARIFY_INVALID", fmt.Sprintf("question %q must be a non-empty question (≤500 chars, ending in '?')", t))
		}
		n++
		qs = append(qs, Question{ID: fmt.Sprintf("llm.%d", n), Pack: "generic", Kind: "text", Field: "clarifications",
			Optional: true, Text: t, Why: strings.TrimSpace(q.Why)})
	}
	return qs, nil
}

// AddExtra appends questions (deduplicated by text) to the interview.
func (s *State) AddExtra(qs []Question) int {
	added := 0
	for _, q := range qs {
		dup := false
		for _, e := range s.Extra {
			dup = dup || e.Text == q.Text
		}
		if !dup {
			s.Extra = append(s.Extra, q)
			added++
		}
	}
	return added
}

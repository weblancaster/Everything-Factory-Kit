package interview

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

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
	in, err := parseQuestions(b)
	if err != nil {
		return nil, err
	}
	// Drop repeats of existing intent-level questions, and number after the highest llm.N.
	seen, top := map[string]bool{}, 0
	for _, q := range s.Extra {
		if q.Field == "clarifications" {
			seen[q.Text] = true
		}
		if k, ok := strings.CutPrefix(q.ID, "llm."); ok {
			var v int
			if _, err := fmt.Sscanf(k, "%d", &v); err == nil && v > top {
				top = v
			}
		}
	}
	in = slices.DeleteFunc(in, func(q clarifyQ) bool { d := seen[q.Text]; seen[q.Text] = true; return d })
	var qs []Question
	for _, q := range in {
		top++
		qs = append(qs, Question{ID: fmt.Sprintf("llm.%d", top), Pack: "generic", Kind: "text", Field: "clarifications",
			Optional: true, Text: q.Text, Why: q.Why})
	}
	return qs, nil
}

type clarifyQ struct{ Text, Why string }

// parseQuestions decodes and checks a {"questions":[{"text","why"}]} reply.
func parseQuestions(b []byte) ([]clarifyQ, error) {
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
	var qs []clarifyQ
	for _, q := range out.Questions {
		t := strings.TrimSpace(q.Text)
		if t == "" || utf8.RuneCountInString(t) > 500 || !strings.HasSuffix(t, "?") {
			return nil, efkerr.New("INTERVIEW_CLARIFY_INVALID", fmt.Sprintf("question %q must be a non-empty question (≤500 chars, ending in '?')", t))
		}
		qs = append(qs, clarifyQ{t, strings.TrimSpace(q.Why)})
	}
	return qs, nil
}

// ParseWorkflowClarify validates a follow-up pass for one recorded workflow. Same shape and
// limits as ParseClarify; questions get ids wf.<id>.ask.<n> and attach to that workflow.
func ParseWorkflowClarify(b []byte, s *State, wfID string) ([]Question, error) {
	if !slices.ContainsFunc(s.Workflows, func(w Workflow) bool { return w.ID == wfID }) {
		return nil, efkerr.New("INTERVIEW_CLARIFY_INVALID", "no recorded workflow "+wfID)
	}
	in, err := parseQuestions(b)
	if err != nil {
		return nil, err
	}
	// Dedupe against this workflow's follow-ups BEFORE numbering and number past the highest
	// ask.N, so ids never collide.
	count, top, seen := 0, 0, map[string]bool{}
	for _, q := range s.Extra {
		if q.Field == "workflow:"+wfID {
			count++
			seen[q.Text] = true
			var k int
			if _, err := fmt.Sscanf(strings.TrimPrefix(q.ID, "wf."+wfID+".ask."), "%d", &k); err == nil && k > top {
				top = k
			}
		}
	}
	in = slices.DeleteFunc(in, func(q clarifyQ) bool { d := seen[q.Text]; seen[q.Text] = true; return d })
	if count+len(in) > 20 {
		return nil, efkerr.New("INTERVIEW_CLARIFY_INVALID", fmt.Sprintf("workflow %s already has %d follow-up questions; max 20", wfID, count))
	}
	var qs []Question
	for _, q := range in {
		top++
		qs = append(qs, Question{ID: fmt.Sprintf("wf.%s.ask.%d", wfID, top), Pack: "workflow", Kind: "text",
			Field: "workflow:" + wfID, Optional: true, Text: q.Text, Why: q.Why})
	}
	return qs, nil
}

// AddExtra appends questions (deduplicated by text) to the interview.
func (s *State) AddExtra(qs []Question) int {
	added := 0
	for _, q := range qs {
		dup := false
		for _, e := range s.Extra {
			dup = dup || e.Field == q.Field && e.Text == q.Text
		}
		if !dup {
			s.Extra = append(s.Extra, q)
			added++
		}
	}
	return added
}

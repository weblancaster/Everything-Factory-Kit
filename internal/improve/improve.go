// Package improve is the pure core of the improve loop (M9d): candidate specs, blind A/B order,
// the promotion rule and the clarification-loop scan. It decides; internal/cli records events.
//
// A candidate can change only a role's prompt addendum and its skill list. The Spec type has no
// field for models, harnesses, effects, gates, approvals or any other safety key, and ParseSpec
// rejects unknown keys, so a promotion cannot touch them.
package improve

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Target kinds.
const (
	KindAgent    = "agent"    // role prompt and/or skill set
	KindQuestion = "question" // a new interview question (clarification loop); always needs a human
)

// Spec is an agent candidate: the prompt addendum and skill set it gives one role.
type Spec struct {
	Role   string   `json:"role"`
	Prompt string   `json:"prompt,omitempty"`
	Skills []string `json:"skills,omitempty"`
}

// ParseSpec decodes a candidate strictly: unknown keys (model, harness, effects, gates,
// approvals, …) are refused with IMPROVE_SPEC_INVALID.
func ParseSpec(b []byte) (Spec, error) {
	var s Spec
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&s); err != nil {
		return s, efkerr.New("IMPROVE_SPEC_INVALID", "a candidate may set only role, prompt and skills: "+err.Error())
	}
	s.Prompt = strings.TrimSpace(s.Prompt)
	if s.Role == "" || (s.Prompt == "" && len(s.Skills) == 0) {
		return s, efkerr.New("IMPROVE_SPEC_INVALID", "a candidate needs a role and a prompt or skills")
	}
	return s, nil
}

// Canonical is the stored form of a spec.
func (s Spec) Canonical() []byte {
	b, _ := json.Marshal(s)
	return b
}

// RoleBody is what the spec puts under "## Role" in the capsule.
func (s Spec) RoleBody() string {
	body := s.Prompt
	if len(s.Skills) > 0 {
		if body != "" {
			body += "\n\n"
		}
		body += "Skills: " + strings.Join(s.Skills, ", ")
	}
	return body
}

// Live is the promoted candidate for a target, or nil (the incumbent is the plain config).
func Live(b board.Board, kind, target string) *board.Candidate {
	for _, c := range b.Candidates {
		if c.Status == "promoted" && c.TargetKind == kind && c.TargetID == target {
			return c
		}
	}
	return nil
}

// Swap reports whether the candidate is shown as "B" for this task. Deterministic per
// (candidate, task) so a rerun is reproducible, and unknown to the reviewer.
func Swap(candidate, task string) bool {
	h := sha256.Sum256([]byte(candidate + "\x00" + task))
	return h[0]&1 == 1
}

// Verdict is the promotion decision for a candidate.
type Verdict struct {
	Promote bool   `json:"promote"`
	Reason  string `json:"reason"`
}

// Decide promotes when the candidate won at least minWins blind comparisons, won more than it
// lost, and failed gates no more often than the incumbent did on the same tasks.
func Decide(c board.Candidate, minWins int) Verdict {
	switch {
	case c.Wins < minWins:
		return Verdict{false, fmt.Sprintf("%d wins, needs %d (improve.min_wins)", c.Wins, minWins)}
	case c.Wins <= c.Losses:
		return Verdict{false, fmt.Sprintf("%d wins vs %d losses", c.Wins, c.Losses)}
	case c.FailsCand > c.FailsIncumb:
		return Verdict{false, fmt.Sprintf("gate failures rose: %d vs %d", c.FailsCand, c.FailsIncumb)}
	}
	return Verdict{true, fmt.Sprintf("%d wins, %d losses, %d ties; gate failures %d vs %d", c.Wins, c.Losses, c.Ties, c.FailsCand, c.FailsIncumb)}
}

// Repeat is a blocked_human reason seen on at least two tasks.
type Repeat struct {
	Reason string   `json:"reason"`
	Tasks  []string `json:"tasks"`
}

// Repeats finds blocked_human reasons that occur twice or more and have no question candidate
// yet: each becomes a proposed interview question (clarification loop).
func Repeats(b board.Board) []Repeat {
	by := map[string][]string{}
	for id, t := range b.Tasks {
		if t.Status == board.StatusBlockedHuman && t.LastError != "" {
			by[t.LastError] = append(by[t.LastError], id)
		}
	}
	var out []Repeat
	for r, ts := range by {
		if len(ts) < 2 || b.Candidates[QuestionID(r)] != nil {
			continue
		}
		sort.Strings(ts)
		out = append(out, Repeat{r, ts})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Reason < out[j].Reason })
	return out
}

// QuestionID is the candidate id for a repeated blocked_human reason.
func QuestionID(reason string) string {
	h := sha256.Sum256([]byte(reason))
	return fmt.Sprintf("q-%x", h[:4])
}

// QuestionText is the interview question proposed for a repeated reason.
func QuestionText(r Repeat) string {
	return fmt.Sprintf("Tasks %s stopped for you with %q. What should the factory do in that case without asking?",
		strings.Join(r.Tasks, ", "), r.Reason)
}

package usage

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
)

// SourceHermesSession marks an activity record read from `hermes sessions export`.
const SourceHermesSession = "hermes-session"

const maxTools, maxSkills = 64, 32

var nameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,63}$`)

// Activity is what a worker did in one run: tool calls by name and the skills it loaded with
// skill_view. Only validated names and counts are kept, never arguments, outputs or message text.
// Partial: the session continued an earlier (compressed) one, or a cap dropped names.
type Activity struct {
	Tools   map[string]int `json:"tools,omitempty"`
	Skills  []string       `json:"skills,omitempty"`
	Source  string         `json:"source"`
	Partial bool           `json:"partial,omitempty"`
}

type hermesCall struct {
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

// toolCalls accepts the export's array or a JSON string that holds one.
func toolCalls(raw json.RawMessage) []hermesCall {
	var calls []hermesCall
	if json.Unmarshal(raw, &calls) == nil {
		return calls
	}
	var s string
	if json.Unmarshal(raw, &s) == nil && json.Unmarshal([]byte(s), &calls) == nil {
		return calls
	}
	return nil
}

// skillOf names the skill a tool call loads: skill_view's "name" argument, or the folder of a
// read_file of a SKILL.md (efk's capsule tells workers to read each kit skill's SKILL.md). "" if none.
func skillOf(tool, args string) string {
	var arg struct {
		Name string `json:"name"`
		Path string `json:"path"`
	}
	if json.Unmarshal([]byte(args), &arg) != nil {
		return ""
	}
	s := ""
	switch {
	case tool == "skill_view":
		s = arg.Name
	case tool == "read_file" && path.Base(arg.Path) == "SKILL.md":
		s = path.Base(path.Dir(arg.Path))
	}
	if !nameRE.MatchString(s) {
		return ""
	}
	return s
}

// ParseHermesSession reads `hermes sessions export --format jsonl` output: the first line that is a
// session object with a messages array. Tool calls are counted on assistant messages; skillOf names
// the skills they load (first use first, unique).
func ParseHermesSession(b []byte) (Activity, error) {
	for _, line := range bytes.Split(b, []byte("\n")) {
		var s struct {
			Parent   *string `json:"parent_session_id"`
			Messages []struct {
				Role      string          `json:"role"`
				ToolCalls json.RawMessage `json:"tool_calls"`
			} `json:"messages"`
		}
		if json.Unmarshal(bytes.TrimSpace(line), &s) != nil || s.Messages == nil {
			continue
		}
		a := Activity{Source: SourceHermesSession, Partial: s.Parent != nil && *s.Parent != ""}
		seen := map[string]bool{}
		for _, m := range s.Messages {
			if m.Role != "assistant" || len(m.ToolCalls) == 0 {
				continue
			}
			for _, c := range toolCalls(m.ToolCalls) {
				name := c.Function.Name
				if !nameRE.MatchString(name) {
					continue
				}
				if a.Tools[name] == 0 && len(a.Tools) >= maxTools {
					a.Partial = true
					continue
				}
				if a.Tools == nil {
					a.Tools = map[string]int{}
				}
				a.Tools[name]++
				skill := skillOf(name, c.Function.Arguments)
				if skill == "" || seen[skill] {
					continue
				}
				if len(a.Skills) >= maxSkills {
					a.Partial = true
					continue
				}
				seen[skill] = true
				a.Skills = append(a.Skills, skill)
			}
		}
		return a, nil
	}
	return Activity{}, fmt.Errorf("usage: no session object in the hermes export")
}

// ReadActivity reads a run's activity.json and validates it again, to the contract ParseHermesSession
// writes: names that fail the id pattern and counts below 1 are dropped, skills are unique in
// first-use order, and a valid name that a cap drops marks the record partial (which tools a cap
// drops is arbitrary: a JSON object has no order). Any source other than hermes-session is refused.
func ReadActivity(b []byte) (Activity, error) {
	var in Activity
	if err := json.Unmarshal(b, &in); err != nil {
		return Activity{}, fmt.Errorf("usage: activity file: %w", err)
	}
	if in.Source != SourceHermesSession {
		return Activity{}, fmt.Errorf("usage: activity source %q", in.Source)
	}
	out := Activity{Source: in.Source, Partial: in.Partial}
	for k, v := range in.Tools {
		if v < 1 || !nameRE.MatchString(k) {
			continue
		}
		if len(out.Tools) >= maxTools {
			out.Partial = true
			continue
		}
		if out.Tools == nil {
			out.Tools = map[string]int{}
		}
		out.Tools[k] = v
	}
	seen := map[string]bool{}
	for _, s := range in.Skills {
		if !nameRE.MatchString(s) || seen[s] {
			continue
		}
		if len(out.Skills) >= maxSkills {
			out.Partial = true
			continue
		}
		seen[s] = true
		out.Skills = append(out.Skills, s)
	}
	return out, nil
}

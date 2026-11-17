// Package plan parses plan files for `efk plan add`: markdown (one `## ` heading per task) or
// YAML ({id, tier, tasks: [{id, role, description}]}).
package plan

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Task is one unit of work a plan queues.
type Task struct {
	ID          string `yaml:"id" json:"id"`
	Role        string `yaml:"role,omitempty" json:"role,omitempty"`
	Description string `yaml:"description,omitempty" json:"description,omitempty"`
}

// Response answers one blocker of the plan's previous review. Action is FIX or CONTEST.
type Response struct {
	ID     string `yaml:"id" json:"id"`
	Action string `yaml:"action" json:"action"`
	Note   string `yaml:"note" json:"note"`
}

// Plan is a parsed plan. Tier is AUTO | REVIEWED | HUMAN. Responses (omitted when empty, so
// plans without them hash as before) answer the previous review's blockers on a revision.
type Plan struct {
	ID        string     `yaml:"id" json:"id"`
	Tier      string     `yaml:"tier,omitempty" json:"tier,omitempty"`
	Tasks     []Task     `yaml:"tasks" json:"tasks"`
	Responses []Response `yaml:"responses,omitempty" json:"responses,omitempty"`
}

var idRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func bad(m string) error {
	return efkerr.New("PLAN_INVALID", m)
}

// Parse reads a plan from name (used for the default id and format) and body. defaultRole is
// given to tasks that name none.
func Parse(name string, body []byte, defaultRole string) (Plan, error) {
	var p Plan
	ext := strings.ToLower(filepath.Ext(name))
	if ext == ".yaml" || ext == ".yml" {
		if err := yaml.Unmarshal(body, &p); err != nil {
			return p, bad(name + ": " + err.Error())
		}
	} else {
		p = parseMarkdown(body)
	}
	if p.ID == "" {
		p.ID = Slug(strings.TrimSuffix(filepath.Base(name), filepath.Ext(name)))
	}
	if p.Tier == "" {
		p.Tier = "AUTO"
	}
	return p, p.check(defaultRole)
}

func (p *Plan) check(defaultRole string) error {
	if !idRe.MatchString(p.ID) {
		return bad(fmt.Sprintf("plan id %q: use letters, digits, - or _", p.ID))
	}
	switch p.Tier {
	case "AUTO", "REVIEWED", "HUMAN":
	default:
		return bad("tier must be AUTO, REVIEWED or HUMAN")
	}
	seenR := map[string]bool{}
	for _, r := range p.Responses {
		switch {
		case !idRe.MatchString(r.ID):
			return bad(fmt.Sprintf("response id %q: use letters, digits, - or _", r.ID))
		case seenR[r.ID]:
			return bad("duplicate response for " + r.ID)
		case r.Action != "FIX" && r.Action != "CONTEST":
			return bad("response " + r.ID + ": action must be FIX or CONTEST")
		case strings.TrimSpace(r.Note) == "":
			return bad("response " + r.ID + ": needs a note saying what changed or why not")
		}
		seenR[r.ID] = true
	}
	if len(p.Tasks) == 0 {
		return bad("plan needs at least one task (markdown: one `## ` heading per task)")
	}
	seen := map[string]bool{}
	for i := range p.Tasks {
		t := &p.Tasks[i]
		if !idRe.MatchString(t.ID) {
			return bad(fmt.Sprintf("task id %q: use letters, digits, - or _", t.ID))
		}
		if seen[t.ID] {
			return bad("duplicate task id " + t.ID)
		}
		seen[t.ID] = true
		if t.Role == "" {
			t.Role = defaultRole
		}
		if t.Role == "" {
			return bad("task " + t.ID + " names no role and the config has no PRODUCE role")
		}
	}
	return nil
}

// responseRe is a markdown response line before the first task: `- <blocker id>: FIX|CONTEST <note>`.
var responseRe = regexp.MustCompile(`^- ([A-Za-z0-9_-]+): (FIX|CONTEST)\s+(.+)$`)

// parseMarkdown: optional `# Title` (ignored), optional `tier: X` line before the first task,
// optional response lines (`- <id>: FIX|CONTEST <note>`) before the first task,
// then one `## [id:] heading` per task with the following text as its description. A
// `role: R` line directly under a heading sets the task's role.
func parseMarkdown(b []byte) Plan {
	var p Plan
	var cur *Task
	var desc []string
	flush := func() {
		if cur != nil {
			cur.Description = strings.TrimSpace(strings.Join(desc, "\n"))
			p.Tasks = append(p.Tasks, *cur)
		}
		cur, desc = nil, nil
	}
	for _, line := range strings.Split(string(b), "\n") {
		trim := strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(trim, "## "):
			flush()
			h := strings.TrimSpace(trim[3:])
			id, title, ok := strings.Cut(h, ":")
			if !ok || !idRe.MatchString(strings.TrimSpace(id)) {
				id, title = Slug(h), h
			}
			cur = &Task{ID: strings.TrimSpace(id)}
			desc = []string{strings.TrimSpace(title)}
		case cur == nil && strings.HasPrefix(trim, "tier:"):
			p.Tier = strings.ToUpper(strings.TrimSpace(trim[5:]))
		case cur == nil && strings.HasPrefix(trim, "id:"):
			p.ID = strings.TrimSpace(trim[3:])
		case cur == nil && responseRe.MatchString(trim):
			m := responseRe.FindStringSubmatch(trim)
			p.Responses = append(p.Responses, Response{ID: m[1], Action: m[2], Note: strings.TrimSpace(m[3])})
		case cur != nil && len(desc) == 1 && strings.HasPrefix(trim, "role:"):
			cur.Role = strings.TrimSpace(trim[5:])
		case cur != nil:
			desc = append(desc, line)
		}
	}
	flush()
	return p
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

// Slug lowercases s and joins its alphanumeric runs with '-', max 40 chars.
func Slug(s string) string {
	s = strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(s), "-"), "-")
	if len(s) > 40 {
		s = strings.TrimRight(s[:40], "-")
	}
	return s
}

// Find returns task id of p.
func (p Plan) Find(id string) (Task, bool) {
	for _, t := range p.Tasks {
		if t.ID == id {
			return t, true
		}
	}
	return Task{}, false
}

// Package plan parses plan files for `efk plan add`: markdown (one `## ` heading per task) or
// YAML ({id, tier, tasks: [{id, role, description}]}).
package plan

import (
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Task is one unit of work a plan queues.
type Task struct {
	ID          string `yaml:"id" json:"id"`
	Role        string `yaml:"role,omitempty" json:"role,omitempty"`
	Description string `yaml:"description,omitempty" json:"description,omitempty"`
	// DependsOn names tasks that must be released before this one is claimed: a bare id for a
	// task of this plan, or <plan>.<task> (this plan's or another's). Omitted when empty, so
	// plans without dependencies hash as before.
	DependsOn []string `yaml:"depends_on,omitempty" json:"depends_on,omitempty"`
	// Workflow is the id of the interview workflow the task belongs to (set by the plan templates
	// efk init writes); a folder factory files the task's output under outputs/<workflow>/.
	// Omitted when empty, so plans without it hash as before.
	Workflow string `yaml:"workflow,omitempty" json:"workflow,omitempty"`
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
	// Context is the plan-wide text before the first task (shared constraints, gates, ...), shown
	// to reviewers and workers. Omitted when empty, so plans without a preamble hash as before.
	Context string `yaml:"context,omitempty" json:"context,omitempty"`
	// Title is the markdown `# Title` line, shown by `efk plan show`. Omitted when empty, so
	// plans without a title hash as before.
	Title string `yaml:"title,omitempty" json:"title,omitempty"`
}

var idRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// ValidID reports whether id is a valid plan or task id.
func ValidID(id string) bool { return idRe.MatchString(id) }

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
		if t.Workflow != "" && !idRe.MatchString(t.Workflow) {
			return bad(fmt.Sprintf("task %s: workflow %q: use letters, digits, - or _", t.ID, t.Workflow))
		}
		if t.Role == "" {
			t.Role = defaultRole
		}
		if t.Role == "" {
			return bad("task " + t.ID + " names no role and the config has no PRODUCE role")
		}
	}
	return p.checkDeps()
}

// checkDeps applies the same-plan dependency rules: every dependency on this plan names one of
// its tasks, no task depends on itself, and the graph has no cycle. Cross-plan ids are checked
// against the board by the CLI.
func (p *Plan) checkDeps() error {
	if err := p.checkProseDeps(); err != nil {
		return err
	}
	edges := map[string][]string{}
	for _, t := range p.Tasks {
		for _, d := range t.DependsOn {
			full := p.FullDep(d)
			if !p.IsOwn(full) {
				if !validFullID(full) {
					return bad(fmt.Sprintf("task %s: depends_on %q: use <task> or <plan>.<task>", t.ID, d))
				}
				continue
			}
			short := strings.TrimPrefix(full, p.ID+".")
			if _, ok := p.Find(short); !ok {
				return bad(fmt.Sprintf("task %s: depends_on %q names no task of plan %s", t.ID, d, p.ID))
			}
			if short == t.ID {
				return bad(fmt.Sprintf("task %s: depends_on %q is a dependency on itself", t.ID, d))
			}
			edges[t.ID] = append(edges[t.ID], short)
		}
	}
	state := map[string]int{} // 0 new, 1 on the path, 2 done
	var visit func(id string) string
	visit = func(id string) string {
		state[id] = 1
		for _, n := range edges[id] {
			switch state[n] {
			case 1:
				return n
			case 0:
				if c := visit(n); c != "" {
					return c
				}
			}
		}
		state[id] = 2
		return ""
	}
	for _, t := range p.Tasks {
		if state[t.ID] == 0 {
			if c := visit(t.ID); c != "" {
				return bad(fmt.Sprintf("depends_on cycle through task %s", c))
			}
		}
	}
	return nil
}

func validFullID(s string) bool {
	plan, task, ok := strings.Cut(s, ".")
	return ok && idRe.MatchString(plan) && idRe.MatchString(task)
}

// FullDep normalises a dependency id: a bare id x becomes <this plan>.x; a full id stays.
func (p Plan) FullDep(d string) string {
	d = strings.TrimSpace(d)
	if !strings.Contains(d, ".") {
		return p.ID + "." + d
	}
	return d
}

// IsOwn reports whether the full id names a task of this plan.
func (p Plan) IsOwn(full string) bool { return strings.HasPrefix(full, p.ID+".") }

// FullDeps is t's dependencies as full ids (<plan>.<task>), duplicates dropped, order kept.
// It is nil when t has none.
func (p Plan) FullDeps(t Task) []string {
	var out []string
	for _, d := range t.DependsOn {
		f := p.FullDep(d)
		if !slices.Contains(out, f) {
			out = append(out, f)
		}
	}
	return out
}

// responseRe is a markdown response line before the first task: `- <blocker id>: FIX|CONTEST <note>`.
var responseRe = regexp.MustCompile(`^- ([A-Za-z0-9_-]+): (FIX|CONTEST)\s+(.+)$`)

// parseMarkdown: optional `# Title` (ignored), optional `tier: X` line before the first task,
// optional response lines (`- <id>: FIX|CONTEST <note>`) before the first task,
// any other text before the first task (Context), then one `## [id:] heading` per task with the following text as its description. A
// `role: R` line directly under a heading sets the task's role, and a `depends_on: a, b` line
// there its dependencies (the two lines may come in either order).
func parseMarkdown(b []byte) Plan {
	var p Plan
	var cur *Task
	var desc, pre []string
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
		case cur != nil && len(desc) == 1 && strings.HasPrefix(trim, "depends_on:"):
			for _, d := range strings.Split(trim[len("depends_on:"):], ",") {
				if d = strings.TrimSpace(d); d != "" {
					cur.DependsOn = append(cur.DependsOn, d)
				}
			}
		case cur != nil:
			desc = append(desc, line)
		case cur == nil && p.Title == "" && strings.HasPrefix(trim, "# "):
			p.Title = strings.TrimSpace(trim[2:])
		case len(p.Tasks) == 0 && !strings.HasPrefix(trim, "# "):
			pre = append(pre, strings.TrimRight(line, " \t\r"))
		}
	}
	flush()
	p.Context = strings.TrimSpace(strings.Join(pre, "\n"))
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

// RequestTitleRunes caps RequestTitle, including the trailing "…".
const RequestTitleRunes = 60

// RequestTitle is a short readable title for a request: its first sentence (up to the first
// ". ", "? ", "! " or newline; a trailing "." is dropped), at most RequestTitleRunes runes, cut at
// a word boundary with "…" when longer. Blank input gives "". desktop/ui/src/request.ts mirrors it.
func RequestTitle(req string) string {
	s := strings.TrimSpace(req)
	if i := strings.IndexAny(s, "\r\n"); i >= 0 {
		s = s[:i]
	}
	for i := 0; i+1 < len(s); i++ {
		if (s[i] == '.' || s[i] == '?' || s[i] == '!') && (s[i+1] == ' ' || s[i+1] == '\t') {
			s = s[:i+1]
			break
		}
	}
	s = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(s), "."))
	r := []rune(s)
	if len(r) <= RequestTitleRunes {
		return s
	}
	cut := r[:RequestTitleRunes-1]
	if r[RequestTitleRunes-1] != ' ' {
		for i := len(cut) - 1; i > 0; i-- {
			if cut[i] == ' ' {
				cut = cut[:i]
				break
			}
		}
	}
	return strings.TrimRight(string(cut), " ") + "…"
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

var proseDepRe = regexp.MustCompile(`(?i)\bdepends on ([A-Za-z0-9_-]+)`)

// checkProseDeps rejects a task whose description says "depends on <id>" for a task of the same
// plan that is not in its depends_on: the engine only honours the depends_on line.
func (p *Plan) checkProseDeps() error {
	for _, t := range p.Tasks {
		declared := map[string]bool{}
		for _, d := range t.DependsOn {
			declared[strings.TrimPrefix(p.FullDep(d), p.ID+".")] = true
		}
		for _, m := range proseDepRe.FindAllStringSubmatch(t.Description, -1) {
			id := m[1]
			if id == t.ID || declared[id] {
				continue
			}
			if _, ok := p.Find(id); ok {
				return bad(fmt.Sprintf("task %s: description says it depends on %s but depends_on does not list it; add a `depends_on: %s` line directly under the task heading", t.ID, id, id))
			}
		}
	}
	return nil
}

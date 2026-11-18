package worker

import (
	"bytes"
	_ "embed"
	"strings"
	"text/template"
)

//go:embed capsule.md.tmpl
var capsuleTmpl string

var capsuleT = template.Must(template.New("capsule").Funcs(template.FuncMap{"join": strings.Join}).Parse(capsuleTmpl))

// CapsuleSkill is one vendored skill: Path is the absolute SKILL.md.
type CapsuleSkill struct {
	Name, Description, Path string
	// Scripts are absolute paths of the skill's third-party scripts (sorted).
	Scripts []string
}

// Capsule is everything a worker is told for one run. Rendered to <run_dir>/capsule.md.
type Capsule struct {
	TaskID       string
	Attempt      int
	Description  string
	Intent       string   // excerpt of the user's intent; empty = section omitted
	Rubric       []string // what the verifier will score
	Lessons      []string // human-approved lessons for this role
	Role         string
	RoleBody     string
	Workspace    string
	ArtifactsDir string
	ResultPath   string
	Checks       []string
	// Branch, when set, is the git branch the worker commits on (EFK pushes it).
	Branch string
	// Review marks a PLAN_REVIEW run: its Deliver section asks only for review.json and a summary-only result.json.
	Review bool
	// Skills are the installed skills listed in the Skills section; empty = section omitted.
	Skills []CapsuleSkill
}

// Render executes the capsule template.
func (c Capsule) Render() ([]byte, error) {
	var b bytes.Buffer
	if err := capsuleT.Execute(&b, c); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

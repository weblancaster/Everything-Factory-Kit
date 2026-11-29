package cli

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	shipped "github.com/weblancaster/Everything-Factory-Kit/SKILLS"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// planSkillDesc is the efk-plan frontmatter description (TestPlanSkillDescMatchesFrontmatter).
const planSkillDesc = "Use when writing or reviewing an EFK plan (PLAN / PLAN_REVIEW). Plans that parse, schedule, and pass review."

// planStage reports whether stage is a planning stage (PLAN or PLAN_REVIEW).
func planStage(stage string) bool { return stage == "PLAN" || stage == "PLAN_REVIEW" }

// planSkill copies the built-in efk-plan skill into the run dir, so planners get it offline and
// pinned to this binary whether or not it is installed in any harness. nil on a copy failure.
func planSkill(runDir string) []worker.CapsuleSkill {
	sub, err := fs.Sub(shipped.FS, "efk-plan")
	if err != nil {
		return nil
	}
	dst := filepath.Join(runDir, "skills", "efk-plan")
	if err := os.CopyFS(dst, sub); err != nil {
		return nil
	}
	return []worker.CapsuleSkill{{Name: "efk-plan", Description: planSkillDesc, Path: filepath.Join(dst, "SKILL.md")}}
}

const (
	intentExcerptMax = 4096
	intentTruncated  = "\n…(truncated)"
)

// intentFor is the capsule Intent text for a run of stage: the factory's intent excerpt for
// planning stages, "" otherwise.
func intentFor(stage, factoryDir string) string {
	if !planStage(stage) {
		return ""
	}
	return intentExcerpt(factoryDir)
}

// intentExcerpt renders <dir>/intent.yaml as a markdown list (empty fields omitted), at most
// intentExcerptMax bytes cut at a line boundary plus intentTruncated. "" when the file is
// missing or invalid: a factory set up without `efk interview` simply has no intent.
func intentExcerpt(dir string) string {
	b, err := os.ReadFile(filepath.Join(dir, "intent.yaml"))
	if err != nil {
		return ""
	}
	in, err := interview.ParseIntent(b)
	if err != nil {
		return ""
	}
	var lines []string
	list := func(label string, xs []string) {
		if len(xs) == 0 {
			return
		}
		lines = append(lines, "- "+label+":")
		for _, x := range xs {
			lines = append(lines, "  - "+oneLine(x))
		}
	}
	if len(in.Packs) > 0 {
		lines = append(lines, "- Packs: "+strings.Join(in.Packs, ", "))
	}
	list("Goals", in.Goals)
	list("Constraints", in.Constraints)
	list("Never without me", in.NeverWithoutMe)
	list("Success metrics", in.SuccessMetrics)
	if in.Cadence != "" {
		lines = append(lines, "- Cadence: "+oneLine(in.Cadence))
	}
	packs := make([]string, 0, len(in.Pack))
	for p := range in.Pack {
		packs = append(packs, p)
	}
	sort.Strings(packs)
	for _, p := range packs {
		keys := make([]string, 0, len(in.Pack[p]))
		for k := range in.Pack[p] {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			lines = append(lines, fmt.Sprintf("- %s.%s: %s", p, k, oneLine(in.Pack[p][k])))
		}
	}
	list("Clarifications", in.Clarifications)
	out := ""
	for _, l := range lines {
		next := l
		if out != "" {
			next = out + "\n" + l
		}
		if len(next) > intentExcerptMax {
			return out + intentTruncated
		}
		out = next
	}
	return out
}

func oneLine(s string) string { return strings.Join(strings.Fields(s), " ") }

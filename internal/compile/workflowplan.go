package compile

import (
	"fmt"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/routine"
)

// proseDep matches the phrase plan.Parse rejects in task text; user words must never trip it.
var proseDep = regexp.MustCompile(`(?i)\bdepends[ _]on\b`)

func clean(s string) string { return proseDep.ReplaceAllString(oneLine(s), "follows") }

func cleanJoin(xs []string) string {
	c := make([]string, len(xs))
	for i, x := range xs {
		c[i] = clean(x)
	}
	return strings.Join(c, ", ")
}

// WorkflowPlans renders one plan template per run of EFK steps of each workflow, split at every
// step the human does (a release approval does not prove the human did their step). Keys are file
// names (<wf>.plan.yaml, or <wf>.part<k>.plan.yaml when the workflow has a human step); workflows
// with no EFK step produce nothing. Pure: the caller writes the files.
func WorkflowPlans(in interview.Intent) map[string][]byte {
	out := map[string][]byte{}
	for _, wf := range in.Workflows {
		parts, split := workflowParts(wf)
		for k := range parts {
			name, p := partPlan(wf, parts, split, k)
			out[name] = mustYAML(p)
		}
	}
	return out
}

// workflowParts splits wf's steps into runs of consecutive EFK step indexes; split reports a step
// the human does, which names the templates by part.
func workflowParts(wf interview.Workflow) (parts [][]int, split bool) {
	prev := -1
	for i, st := range wf.Steps {
		if !isEFKStep(st) {
			split = true
			continue
		}
		if prev == i-1 && len(parts) > 0 {
			parts[len(parts)-1] = append(parts[len(parts)-1], i)
		} else {
			parts = append(parts, []int{i})
		}
		prev = i
	}
	return parts, split
}

// partPlan is the plan template of part k of wf, and its file name.
func partPlan(wf interview.Workflow, parts [][]int, split bool, k int) (string, plan.Plan) {
	idx, last := parts[k], k == len(parts)-1
	name, id := wf.ID+".plan.yaml", "wf-"+wf.ID
	title := clean(wf.Name)
	if split {
		name, id = fmt.Sprintf("%s.part%d.plan.yaml", wf.ID, k+1), fmt.Sprintf("wf-%s-p%d", wf.ID, k+1)
		title = fmt.Sprintf("%s — part %d", title, k+1)
	}
	var cx []string
	if first := idx[0]; first > 0 {
		me := wf.Steps[first-1]
		l := fmt.Sprintf("Add this part only after you finished step %d: %s.", first, clean(me.Do))
		if len(me.Outputs) > 0 {
			l += fmt.Sprintf(" Its output (%s) is the input for step %d.", cleanJoin(me.Outputs), idx[0]+1)
		}
		cx = append(cx, l)
	}
	cx = append(cx, fmt.Sprintf("Workflow %q, triggered %s. Done when: %s.", clean(wf.Name), clean(wf.Trigger), clean(wf.DoneWhen)))
	if !last {
		n := idx[len(idx)-1] + 1 // the human step right after this part (0-based index n)
		cx = append(cx, fmt.Sprintf("After this part, you do step %d: %s. Then add .factory/workflows/%s.part%d.plan.yaml.", n+1, clean(wf.Steps[n].Do), wf.ID, k+2))
	}
	for _, c := range wf.Clarifications {
		cx = append(cx, "Clarified: "+clean(c))
	}
	tier := "REVIEWED"
	if last && wf.CheckedBy != "" {
		tier = "HUMAN"
	}
	p := plan.Plan{ID: id, Title: title, Tier: tier, Context: strings.Join(cx, "\n") + "\n"}
	for j, i := range idx {
		st := wf.Steps[i]
		d := clean(st.Do)
		if len(st.Inputs) > 0 {
			d += ". Starts from: " + cleanJoin(st.Inputs)
		}
		if len(st.Outputs) > 0 {
			d += ". Produces: " + cleanJoin(st.Outputs)
		}
		t := plan.Task{ID: fmt.Sprintf("s%d", i+1), Role: fmt.Sprintf("wf-%s-s%d", wf.ID, i+1), Description: d + ".", Workflow: wf.ID}
		if j > 0 {
			t.DependsOn = []string{fmt.Sprintf("s%d", idx[j-1]+1)}
		}
		p.Tasks = append(p.Tasks, t)
	}
	return name, p
}

// mustYAML marshals plain structs of strings, which cannot fail.
func mustYAML(v any) []byte {
	b, err := yaml.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

// RoutineSkip is a scheduled workflow that got no routine draft, and why.
type RoutineSkip struct {
	Workflow string `json:"workflow"`
	Reason   string `json:"reason"`
}

// WorkflowRoutines renders a routine draft <wf>.routine.yaml (id wf-<wf>) for each workflow with a
// schedule whose EFK steps form one part that starts at step 1: that part's plan template (tier,
// title, context, tasks) on the workflow's schedule, in its timezone, else zone. A scheduled
// workflow that cannot run on a schedule is a skip (sorted by workflow id) with the reason; an
// unscheduled one is neither. Pure: the caller writes the files; a routine fires only after a
// human adds it (efk routine add) and approves it.
func WorkflowRoutines(in interview.Intent, zone string) (map[string][]byte, []RoutineSkip) {
	out := map[string][]byte{}
	var skips []RoutineSkip
	for _, wf := range in.Workflows {
		if wf.Schedule == "" {
			continue
		}
		parts, split := workflowParts(wf)
		var reason string
		switch {
		case len(parts) == 0:
			reason = "no step for EFK"
		case !isEFKStep(wf.Steps[0]):
			reason = "step 1 is yours; start this workflow yourself, then add its plan"
		case len(parts) > 1:
			reason = "EFK works again after one of your steps; only workflows with one EFK part run on a schedule"
		default:
			_, p := partPlan(wf, parts, split, 0)
			tz := wf.Timezone
			if tz == "" {
				tz = zone
			}
			b := mustYAML(routine.File{ID: "wf-" + wf.ID, Schedule: strings.Join(strings.Fields(wf.Schedule), " "), Timezone: tz,
				Tier: p.Tier, Tasks: p.Tasks, Title: p.Title, Context: p.Context})
			if len(b) <= routine.MaxFileBytes {
				out[wf.ID+".routine.yaml"] = b
				continue
			}
			reason = fmt.Sprintf("routine file would be over %d KB; shorten the workflow's clarifications", routine.MaxFileBytes>>10)
		}
		skips = append(skips, RoutineSkip{Workflow: wf.ID, Reason: reason})
	}
	sort.Slice(skips, func(i, j int) bool { return skips[i].Workflow < skips[j].Workflow })
	return out, skips
}

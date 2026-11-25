package compile

import (
	"fmt"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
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
		// parts: runs of consecutive EFK step indexes.
		var parts [][]int
		split := false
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
		for k, idx := range parts {
			last := k == len(parts)-1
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
			b, err := yaml.Marshal(p)
			if err != nil { // plain structs of strings cannot fail to marshal
				panic(err)
			}
			out[name] = b
		}
	}
	return out
}

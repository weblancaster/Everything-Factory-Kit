package compile

import (
	"testing"
)

// Every task of a workflow plan template carries its workflow id, dashes included (a folder
// factory files the task's output under outputs/<workflow>/).
func TestWorkflowPlansTagWorkflow(t *testing.T) {
	for name, b := range WorkflowPlans(wfOf("morning-scan", "", "eeme")) {
		p := parsePlan(t, name, b)
		if len(p.Tasks) == 0 {
			t.Fatalf("%s: no tasks", name)
		}
		for _, tk := range p.Tasks {
			if tk.Workflow != "morning-scan" {
				t.Fatalf("%s: task %s workflow %q", name, tk.ID, tk.Workflow)
			}
		}
	}
}

package plan

import (
	"strings"
	"testing"
)

// A task's workflow id survives parsing and becomes a folder name, so it must be a plain id.
func TestTaskWorkflow(t *testing.T) {
	p, err := Parse("p.yaml", []byte("id: p\ntasks:\n  - {id: s1, role: r, workflow: morning-scan}\n  - {id: s2, role: r}\n"), "")
	if err != nil || p.Tasks[0].Workflow != "morning-scan" || p.Tasks[1].Workflow != "" {
		t.Fatalf("%+v %v", p.Tasks, err)
	}
	for _, wf := range []string{"../etc", "a/b", ".", "a b"} {
		_, err := Parse("p.yaml", []byte("id: p\ntasks:\n  - {id: s1, role: r, workflow: \""+wf+"\"}\n"), "")
		if err == nil || !strings.Contains(err.Error(), "PLAN_INVALID") || !strings.Contains(err.Error(), "workflow") {
			t.Fatalf("%q: %v", wf, err)
		}
	}
}

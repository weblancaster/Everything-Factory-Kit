package cli

import (
	"os"
	"testing"
)

// A plan task's workflow id reaches the board on task_queued; a task of no workflow has none.
func TestPlanAddCarriesWorkflow(t *testing.T) {
	daemonSetup(t, "AUTO")
	_ = os.WriteFile("w.yaml", []byte("id: w\ntier: AUTO\ntasks:\n  - {id: s1, role: engineer, description: d, workflow: morning-scan}\n"), 0o644)
	if c, out, e := run(t, nil, "plan", "add", "w.yaml"); c != 0 {
		t.Fatal(out, e)
	}
	_ = os.WriteFile("m.md", []byte("id: m\ntier: AUTO\n## a: A\n"), 0o644)
	if c, out, e := run(t, nil, "plan", "add", "m.md"); c != 0 {
		t.Fatal(out, e)
	}
	if w, m := task(t, "w.s1").Workflow, task(t, "m.a").Workflow; w != "morning-scan" || m != "" {
		t.Fatalf("w.s1 %q m.a %q", w, m)
	}
}

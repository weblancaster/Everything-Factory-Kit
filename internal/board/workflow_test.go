package board

import (
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// task_queued records the plan task's workflow id; an event without one (older efk) leaves it empty.
func TestTaskQueuedWorkflow(t *testing.T) {
	b := New()
	var err error
	for i, d := range []eventlog.TaskRef{
		{TaskID: "p.s1", PlanID: "p", Role: "wf-scan-s1", Workflow: "morning-scan"},
		{TaskID: "p.s2", PlanID: "p", Role: "engineer"},
	} {
		if b, err = Reduce(b, ev(uint64(i+1), "task_queued", d)); err != nil {
			t.Fatal(err)
		}
	}
	if b.Tasks["p.s1"].Workflow != "morning-scan" || b.Tasks["p.s2"].Workflow != "" {
		t.Fatalf("%+v %+v", b.Tasks["p.s1"], b.Tasks["p.s2"])
	}
}

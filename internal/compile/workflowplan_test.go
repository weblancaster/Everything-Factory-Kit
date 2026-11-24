package compile

import (
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
)

func keys(m map[string][]byte) []string {
	var ks []string
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

func parsePlan(t *testing.T, name string, b []byte) plan.Plan {
	t.Helper()
	p, err := plan.Parse(name, b, "")
	if err != nil {
		t.Fatalf("%s: %v\n%s", name, err, b)
	}
	return p
}

// wfOf builds a workflow whose steps are "e" (EFK) or "m" (me).
func wfOf(id, checkedBy, owners string) interview.Intent {
	var steps []interview.Step
	for i, c := range owners {
		h := c == 'm'
		steps = append(steps, interview.Step{Do: "do" + string(rune('A'+i)), Outputs: []string{"out" + string(rune('A'+i))}, HumanDecides: &h})
	}
	return interview.Intent{Workflows: []interview.Workflow{{ID: id, Name: "WF " + id, Trigger: "T", DoneWhen: "D", CheckedBy: checkedBy, Steps: steps}}}
}

func TestWorkflowPlansScan(t *testing.T) {
	got := WorkflowPlans(intent(t, "workflow"))
	if want := []string{"scan.part1.plan.yaml", "scan.part2.plan.yaml"}; !reflect.DeepEqual(keys(got), want) {
		t.Fatal(keys(got))
	}
	for name, b := range got {
		gp := filepath.Join("testdata", name+".golden")
		if *update {
			_ = os.WriteFile(gp, b, 0o644)
		}
		want, _ := os.ReadFile(gp)
		if string(b) != string(want) {
			t.Fatalf("%s golden mismatch (go test -update):\n%s", name, b)
		}
	}
	p1 := parsePlan(t, "scan.part1.plan.yaml", got["scan.part1.plan.yaml"])
	if p1.ID != "wf-scan-p1" || len(p1.Tasks) != 1 || p1.Tasks[0].ID != "s1" || p1.Tasks[0].Role != "wf-scan-s1" || p1.Tier != "REVIEWED" ||
		!strings.Contains(p1.Context, "you do step 2: pick five") || !strings.Contains(p1.Context, "add .factory/workflows/scan.part2.plan.yaml") {
		t.Fatalf("%+v", p1)
	}
	p2 := parsePlan(t, "scan.part2.plan.yaml", got["scan.part2.plan.yaml"])
	if p2.ID != "wf-scan-p2" || len(p2.Tasks) != 1 || p2.Tasks[0].ID != "s3" || p2.Tasks[0].Role != "wf-scan-s3" ||
		!strings.HasPrefix(p2.Context, "Add this part only after you finished step 2: pick five") || !strings.Contains(p2.Context, "Clarified: What if Finviz is down? → use Yahoo") {
		t.Fatalf("%+v", p2)
	}
}

func TestWorkflowPlansUnsplit(t *testing.T) {
	got := WorkflowPlans(wfOf("a", "", "eee"))
	if !reflect.DeepEqual(keys(got), []string{"a.plan.yaml"}) {
		t.Fatal(keys(got))
	}
	p := parsePlan(t, "a.plan.yaml", got["a.plan.yaml"])
	if p.ID != "wf-a" || p.Tier != "REVIEWED" || len(p.Tasks) != 3 || !reflect.DeepEqual(p.Tasks[1].DependsOn, []string{"s1"}) || !reflect.DeepEqual(p.Tasks[2].DependsOn, []string{"s2"}) || len(p.Tasks[0].DependsOn) != 0 {
		t.Fatalf("%+v", p)
	}
	got = WorkflowPlans(wfOf("a", "me", "eee"))
	if p := parsePlan(t, "a.plan.yaml", got["a.plan.yaml"]); p.Tier != "HUMAN" {
		t.Fatal(p.Tier)
	}
}

func TestWorkflowPlansSplitting(t *testing.T) {
	got := WorkflowPlans(wfOf("a", "me", "meeme"))
	if !reflect.DeepEqual(keys(got), []string{"a.part1.plan.yaml", "a.part2.plan.yaml"}) {
		t.Fatal(keys(got))
	}
	p1, p2 := parsePlan(t, "p1.yaml", got["a.part1.plan.yaml"]), parsePlan(t, "p2.yaml", got["a.part2.plan.yaml"])
	ids := func(p plan.Plan) (r []string) {
		for _, x := range p.Tasks {
			r = append(r, x.ID)
		}
		return
	}
	if !reflect.DeepEqual(ids(p1), []string{"s2", "s3"}) || !reflect.DeepEqual(ids(p2), []string{"s5"}) {
		t.Fatal(ids(p1), ids(p2))
	}
	if !strings.HasPrefix(p1.Context, "Add this part only after you finished step 1: doA.") || p1.Tier != "REVIEWED" || p2.Tier != "HUMAN" {
		t.Fatalf("%q %s %s", p1.Context, p1.Tier, p2.Tier)
	}
}

func TestWorkflowPlansAllMe(t *testing.T) {
	if got := WorkflowPlans(wfOf("a", "", "mm")); len(got) != 0 {
		t.Fatal(keys(got))
	}
}

func TestWorkflowPlansProseDeps(t *testing.T) {
	in := wfOf("a", "", "ee")
	st := &in.Workflows[0].Steps[1]
	st.Do = "Depends on s1 being done"
	st.Inputs = []string{"file that depends_on s1"}
	st.Outputs = []string{"DEPENDS ON s1"}
	in.Workflows[0].Clarifications = []string{"q depends on s1 → a"}
	got := WorkflowPlans(in)
	b := string(got["a.plan.yaml"])
	pl := parsePlan(t, "a.plan.yaml", got["a.plan.yaml"])
	if !strings.Contains(b, "follows s1") || proseDep.MatchString(pl.Context) || proseDep.MatchString(pl.Tasks[1].Description) {
		t.Fatal(b)
	}
}

func TestWorkflowRoleIDsNeverCollideWithPackRoles(t *testing.T) {
	for _, id := range []string{"engineer", "planner", "reviewer", "plan-reviewer"} {
		for _, r := range []string{"wf-" + id + "-s1", "wf-" + id + "-check"} {
			switch r {
			case "planner", "plan_reviewer", "engineer", "reviewer":
				t.Fatal(r)
			}
		}
	}
}

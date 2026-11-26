package compile

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/routine"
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

// wfRoles reports every wf-* role as an existing producer, as the config compiled from the same
// intent has them (I-5).
func wfRoles(r string) (bool, bool) {
	ok := strings.HasPrefix(r, "wf-")
	return ok, ok
}

// golden compares b with testdata/<name>.golden (go test -update rewrites it).
func golden(t *testing.T, name string, b []byte) {
	t.Helper()
	gp := filepath.Join("testdata", name+".golden")
	if *update {
		_ = os.WriteFile(gp, b, 0o644)
	}
	if want, _ := os.ReadFile(gp); string(b) != string(want) {
		t.Fatalf("%s golden mismatch (go test -update):\n%s", name, b)
	}
}

// AC-7..AC-10: one routine draft per scheduled workflow whose EFK steps form one part that starts at
// step 1, with that part's tier, title, context and tasks (I-2) and a file routine.Parse accepts
// (I-5); a scheduled workflow that cannot run on a schedule is skipped with its reason; an
// unscheduled one gets neither.
func TestWorkflowRoutines(t *testing.T) {
	in := intent(t, "scheduled")
	got, skips := WorkflowRoutines(in, "America/Los_Angeles")
	if want := []string{"scan.routine.yaml", "trail.routine.yaml"}; !reflect.DeepEqual(keys(got), want) {
		t.Fatal(keys(got))
	}
	for name, b := range got {
		golden(t, name, b)
	}
	want := []RoutineSkip{
		{Workflow: "late", Reason: "step 1 is yours; start this workflow yourself, then add its plan"},
		{Workflow: "mine", Reason: "no step for EFK"},
		{Workflow: "split", Reason: "EFK works again after one of your steps; only workflows with one EFK part run on a schedule"},
	}
	if !reflect.DeepEqual(skips, want) {
		t.Fatalf("%+v", skips)
	}
	plans := WorkflowPlans(in)
	for name, part1 := range map[string]string{"scan.routine.yaml": "scan.plan.yaml", "trail.routine.yaml": "trail.part1.plan.yaml"} {
		f, err := routine.Parse(got[name], "", wfRoles)
		if err != nil {
			t.Fatalf("%s: %v\n%s", name, err, got[name])
		}
		p := parsePlan(t, part1, plans[part1])
		ft, _ := json.Marshal(f.Tasks)
		pt, _ := json.Marshal(p.Tasks)
		if string(ft) != string(pt) || f.ID != "wf-"+strings.TrimSuffix(name, ".routine.yaml") || f.Tier != p.Tier || f.Title != p.Title || f.Context != p.Context {
			t.Fatalf("%s vs %s:\n%s\n%s\n%+v\n%+v", name, part1, ft, pt, f, p)
		}
	}
	scan, _ := routine.Parse(got["scan.routine.yaml"], "", wfRoles)
	trail, _ := routine.Parse(got["trail.routine.yaml"], "", wfRoles)
	if scan.Schedule != "30 8 * * 1-5" || scan.Timezone != "America/New_York" || scan.Tier != "REVIEWED" || scan.Title != "Morning watchlist scan" ||
		len(scan.Tasks) != 1 || scan.Tasks[0].Workflow != "scan" || !strings.Contains(scan.Context, "Clarified: What if Finviz is down? → use Yahoo") {
		t.Fatalf("%+v", scan)
	}
	if trail.Timezone != "America/Los_Angeles" || trail.Tier != "HUMAN" || trail.Title != "Friday trail — part 1" || len(trail.Tasks) != 2 ||
		trail.Tasks[0].ID != "s1" || trail.Tasks[1].ID != "s2" || !reflect.DeepEqual(trail.Tasks[1].DependsOn, []string{"s1"}) {
		t.Fatalf("%+v", trail)
	}
	if r, s := WorkflowRoutines(intent(t, "workflow"), "UTC"); len(r) != 0 || len(s) != 0 {
		t.Fatalf("unscheduled workflows: %v %+v", keys(r), s)
	}
}

// The eligibility rules apply in order: no EFK step, then step 1 the human's, then a second EFK part.
func TestWorkflowRoutinesEligibility(t *testing.T) {
	const noEFK, mineFirst, twoParts = "no step for EFK", "step 1 is yours; start this workflow yourself, then add its plan",
		"EFK works again after one of your steps; only workflows with one EFK part run on a schedule"
	for owners, reason := range map[string]string{"m": noEFK, "mm": noEFK, "me": mineFirst, "meme": mineFirst, "eme": twoParts, "emme": twoParts, "e": "", "ee": "", "eem": "", "emm": ""} {
		in := wfOf("a", "", owners)
		in.Workflows[0].Schedule = "0 9 * * 1"
		got, skips := WorkflowRoutines(in, "UTC")
		switch {
		case reason == "" && (len(skips) != 0 || len(got) != 1 || got["a.routine.yaml"] == nil):
			t.Errorf("%s: %v %+v", owners, keys(got), skips)
		case reason != "" && (len(got) != 0 || !reflect.DeepEqual(skips, []RoutineSkip{{Workflow: "a", Reason: reason}})):
			t.Errorf("%s: %v %+v", owners, keys(got), skips)
		}
	}
}

// I-5 / AC-9: the longest workflow the interview accepts (120-rune name, 19 EFK steps with full
// do/inputs/outputs, a trailing human step that makes the title "<name> — part 1", 20
// clarifications of 1200 ASCII runes) still compiles into a routine file routine.Parse accepts.
func TestWorkflowRoutinesMaxLengthParses(t *testing.T) {
	efk, me := false, true
	w := interview.Workflow{ID: strings.Repeat("m", 48), Name: strings.Repeat("n", 120), Trigger: strings.Repeat("t", 200), DoneWhen: strings.Repeat("d", 300),
		Schedule: "0 9 * * 1", CheckedBy: strings.Repeat("c", 120), ShipsTo: strings.Repeat("s", 120)}
	for i := 0; i < 20; i++ {
		st := interview.Step{Do: strings.Repeat("x", 200), Inputs: []string{strings.Repeat("i", 120)}, Outputs: []string{strings.Repeat("o", 120)}, HumanDecides: &efk}
		if i == 19 {
			st.HumanDecides = &me
		}
		w.Steps = append(w.Steps, st)
		w.Clarifications = append(w.Clarifications, strings.Repeat(string(rune('a'+i)), 1200))
	}
	if err := interview.ValidateWorkflow(w); err != nil {
		t.Fatal(err)
	}
	got, skips := WorkflowRoutines(interview.Intent{Workflows: []interview.Workflow{w}}, "UTC")
	b := got[w.ID+".routine.yaml"]
	if b == nil || len(skips) != 0 {
		t.Fatalf("%v %+v", keys(got), skips)
	}
	f, err := routine.Parse(b, "", wfRoles)
	if err != nil {
		t.Fatalf("%v (%d bytes)", err, len(b))
	}
	if utf8.RuneCountInString(f.Title) != 129 || len(f.Tasks) != 19 || len(f.Context) < 24000 {
		t.Fatalf("title %d runes, %d tasks, context %d bytes", utf8.RuneCountInString(f.Title), len(f.Tasks), len(f.Context))
	}
}

// A scheduled workflow whose routine file would pass routine.MaxFileBytes (20 clarifications of
// 1200 three-byte runes) is skipped with the reason, never written.
func TestWorkflowRoutinesOverSizeSkipped(t *testing.T) {
	in := wfOf("big", "", "e")
	w := &in.Workflows[0]
	w.Schedule = "0 9 * * 1"
	for i := 0; i < 20; i++ {
		w.Clarifications = append(w.Clarifications, strings.Repeat("€", 1200))
	}
	if err := interview.ValidateWorkflow(*w); err != nil {
		t.Fatal(err)
	}
	got, skips := WorkflowRoutines(in, "UTC")
	if len(got) != 0 || !reflect.DeepEqual(skips, []RoutineSkip{{Workflow: "big", Reason: "routine file would be over 64 KB; shorten the workflow's clarifications"}}) {
		t.Fatalf("%v %+v", keys(got), skips)
	}
	if len(WorkflowPlans(in)["big.plan.yaml"]) <= routine.MaxFileBytes {
		t.Fatal("fixture is not over the cap")
	}
}

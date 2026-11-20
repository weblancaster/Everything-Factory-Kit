package cli

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

const titledPlan = "# Billing\nid: q\ntier: AUTO\nShared context.\n## a: A\n## b: B\ndepends_on: a\n"

func addTitledPlan(t *testing.T) {
	t.Helper()
	daemonSetup(t, "AUTO")
	_ = os.WriteFile("q.md", []byte(titledPlan), 0o644)
	if c, out, e := run(t, nil, "plan", "add", "q.md"); c != 0 {
		t.Fatal(out, e)
	}
}

// AC-20 (G2): task show emits plan only when the task has a stored plan.
func TestTaskShowPlan(t *testing.T) {
	addTitledPlan(t)
	Register("task", TaskAdd(effect.NewRegistry()))
	queue(t, "adhoc")
	c, out, e := run(t, nil, "task", "show", "q.b")
	if c != 0 {
		t.Fatal(out, e)
	}
	var sh struct {
		Plan *struct {
			ID, Title, Status, Tier, Context string
			Tasks                            map[string]string
			TaskList                         []struct {
				ID, Role, Description string
				DependsOn             []string `json:"depends_on"`
			} `json:"task_list"`
		} `json:"plan"`
	}
	if err := json.Unmarshal([]byte(out), &sh); err != nil || sh.Plan == nil {
		t.Fatalf("%v %s", err, out)
	}
	p := sh.Plan
	if p.ID != "q" || p.Title != "Billing" || p.Status != "approved" || p.Tier != "AUTO" || !strings.Contains(p.Context, "Shared context.") ||
		p.Tasks["a"] != "queued" || len(p.TaskList) != 2 || p.TaskList[1].ID != "b" || len(p.TaskList[1].DependsOn) != 1 || p.TaskList[0].Role == "" {
		t.Fatalf("%s", out)
	}
	if _, out, _ := run(t, nil, "task", "show", "adhoc"); strings.Contains(out, `"plan"`) {
		t.Fatalf("adhoc task has plan: %s", out)
	}
}

// AC-20 (G3): plan show emits notes (non-blocker findings) and revision only when present.
func TestPlanShowNotesAndRevision(t *testing.T) {
	blockedPlan(t)
	_, out, _ := run(t, nil, "plan", "show", "g1")
	var sh struct {
		Notes    []ReviewFinding `json:"notes"`
		Blockers []ReviewFinding `json:"blockers"`
		Revision *int            `json:"revision"`
	}
	_ = json.Unmarshal([]byte(out), &sh)
	if len(sh.Notes) != 1 || sh.Notes[0].ID != "n1" || len(sh.Blockers) != 2 || sh.Revision != nil {
		t.Fatalf("%s", out)
	}
	writeRevision("- b1: FIX a\n- b2: FIX b\n")
	if c, o, e := run(t, nil, "plan", "add", "g1.md"); c != 0 {
		t.Fatal(o, e)
	}
	_, out, _ = run(t, nil, "plan", "show", "g1")
	sh.Notes, sh.Revision = nil, nil
	_ = json.Unmarshal([]byte(out), &sh)
	if sh.Revision == nil || *sh.Revision != 2 || sh.Notes != nil { // the revision has no review yet
		t.Fatalf("%s", out)
	}
}

func TestPlanShowNoReviewOmitsNotes(t *testing.T) {
	addTitledPlan(t)
	if _, out, _ := run(t, nil, "plan", "show", "q"); strings.Contains(out, `"notes"`) || strings.Contains(out, `"revision"`) {
		t.Fatalf("unexpected keys: %s", out)
	}
	if planNotes(eventlog.Blobs{Dir: t.TempDir()}, nil) != nil {
		t.Fatal("nil review")
	}
}

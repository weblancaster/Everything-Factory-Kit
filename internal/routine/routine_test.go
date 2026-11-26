package routine

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/schedule"
)

func roles(r string) (bool, bool) { return r == "eng" || r == "plan", r == "eng" }

func TestParse(t *testing.T) {
	ok := "id: r\nschedule: '0 9 * * 1'\ntimezone: America/Los_Angeles\ntasks:\n  - {id: a, role: eng}\n  - {id: b, role: eng, depends_on: [a]}\n"
	f, err := Parse([]byte(ok), "eng", roles)
	if err != nil || f.Tier != "AUTO" || len(f.Tasks) != 2 {
		t.Fatalf("%+v %v", f, err)
	}
	for name, body := range map[string]string{
		"role":  strings.Replace(ok, "role: eng}\n  - {id: b", "role: plan}\n  - {id: b", 1),
		"cross": strings.Replace(ok, "[a]", "[p.a]", 1),
		"none":  "id: r\nschedule: '0 9 * * 1'\ntasks: []\n",
		"id":    strings.Replace(ok, "id: r", "id: 'a b'", 1),
	} {
		if _, err := Parse([]byte(body), "eng", roles); err == nil || !strings.Contains(err.Error(), "ROUTINE_INVALID") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := Parse([]byte(strings.Replace(ok, "0 9 * * 1", "bad", 1)), "eng", roles); err == nil || !strings.Contains(err.Error(), "SCHEDULE_INVALID") {
		t.Error(err)
	}
}

func TestLatestDueCollapses(t *testing.T) {
	s, _ := schedule.Parse("0 9 * * 1")
	loc, _ := time.LoadLocation("America/Los_Angeles")
	after := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC).Unix()
	now := time.Date(2026, 11, 25, 0, 0, 0, 0, time.UTC)
	due, ok := LatestDue(s, loc, after, now)
	if !ok || due.Format(time.RFC3339) != "2026-11-23T17:00:00Z" {
		t.Fatal(due)
	}
	if PlanID("r", due) != "r-20261123T1700" {
		t.Fatal(PlanID("r", due))
	}
	if _, ok := LatestDue(s, loc, due.Unix(), now); ok {
		t.Fatal("refired")
	}
}

// AC-5 / I-4: a routine file without title and context keeps its canonical bytes, so its sha256 and
// the approval tokens bound to it stay valid, and the plans it fires hash as before. Both goldens
// were recorded at a324dd0, before the fields existed.
func TestCanonicalWithoutTitleContextUnchanged(t *testing.T) {
	body := "id: r\nschedule: '0 9 * * 1'\ntimezone: America/Los_Angeles\ntier: REVIEWED\ntasks:\n  - {id: a, role: eng, description: do a, workflow: scan}\n  - {id: b, role: eng, depends_on: [a]}\n"
	f, err := Parse([]byte(body), "eng", roles)
	if err != nil {
		t.Fatal(err)
	}
	const file = `{"id":"r","schedule":"0 9 * * 1","timezone":"America/Los_Angeles","tier":"REVIEWED","tasks":[{"id":"a","role":"eng","description":"do a","workflow":"scan"},{"id":"b","role":"eng","depends_on":["a"]}]}`
	const fired = `{"id":"r-20261130T1330","tier":"REVIEWED","tasks":[{"id":"a","role":"eng","description":"do a","workflow":"scan"},{"id":"b","role":"eng","depends_on":["a"]}]}`
	if got := string(Canonical(f)); got != file {
		t.Fatalf("canonical file changed:\n%s", got)
	}
	if got, _ := json.Marshal(Template(f, "r-20261130T1330")); string(got) != fired {
		t.Fatalf("fired plan changed:\n%s", got)
	}
}

// AC-6: title and context parse, survive the stored canonical JSON (firing reads it back), and go
// into every plan the routine fires.
func TestTitleContextReachTheFiredPlan(t *testing.T) {
	body := "id: r\nschedule: '0 9 * * 1'\ntasks:\n  - {id: a, role: eng}\ntitle: Morning scan\ncontext: |\n  Workflow \"Morning scan\".\n  Clarified: x\n"
	f, err := Parse([]byte(body), "eng", roles)
	if err != nil {
		t.Fatal(err)
	}
	var stored File
	if err := json.Unmarshal(Canonical(f), &stored); err != nil {
		t.Fatal(err)
	}
	p := Template(stored, "r-20261130T1330")
	if p.ID != "r-20261130T1330" || p.Title != "Morning scan" || p.Context != "Workflow \"Morning scan\".\nClarified: x\n" || len(p.Tasks) != 1 || p.Tier != "AUTO" {
		t.Fatalf("%+v", p)
	}
}

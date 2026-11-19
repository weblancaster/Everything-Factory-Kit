package routine

import (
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

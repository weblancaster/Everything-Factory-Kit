package sdlc

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// TestVerdictFallbackAbsentGrace: a failed check whose mapped fallback has not appeared yet is
// pending for fallbackAppearGrace after it completed (the fallback job may still be starting),
// then failed as before.
func TestVerdictFallbackAbsentGrace(t *testing.T) {
	now := time.Date(2026, 11, 24, 3, 22, 54, 0, time.UTC)
	old := nowFn
	nowFn = func() time.Time { return now }
	t.Cleanup(func() { nowFn = old })

	fb := map[string]string{"ci-github": "ci"}
	failedAt := func(ts string) string {
		return `{"name":"ci-github","status":"COMPLETED","conclusion":"FAILURE","completedAt":"` + ts + `"}`
	}
	ago := func(d time.Duration) string { return failedAt(now.Add(-d).Format(time.RFC3339)) }
	lintRed := `{"name":"lint","status":"COMPLETED","conclusion":"FAILURE","completedAt":"` + now.Format(time.RFC3339) + `"}`
	ciOK := `{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}`

	cases := []struct {
		name, checks string
		fb           map[string]string
		bad, pend    string
		pendingWith  string
	}{
		{"AC-1 gap: failed 2s ago, fallback absent", ago(2 * time.Second), fb, "", "ci-github", "ci-github"},
		{"AC-2 grace over: failed 3m ago", ago(3 * time.Minute), fb, "ci-github", "", ""},
		{"grace boundary: failed exactly 2m ago", ago(2 * time.Minute), fb, "ci-github", "", ""},
		{"AC-3 no completedAt", `{"name":"ci-github","status":"COMPLETED","conclusion":"FAILURE"}`, fb, "ci-github", "", ""},
		{"AC-4 no fallback mapped", ago(2 * time.Second), nil, "ci-github", "", ""},
		{"AC-5 unparseable completedAt", failedAt("yesterday"), fb, "ci-github", "", ""},
		{"AC-6 future completedAt (clock skew)", failedAt(now.Add(30 * time.Second).Format(time.RFC3339)), fb, "", "ci-github", "ci-github"},
		{"far-future completedAt gets no grace", failedAt(now.Add(3 * time.Hour).Format(time.RFC3339)), fb, "ci-github", "", ""},
		{"future boundary: exactly 2m ahead gets no grace", failedAt(now.Add(2 * time.Minute).Format(time.RFC3339)), fb, "ci-github", "", ""},
		{"future just inside: 1m59s ahead", failedAt(now.Add(119 * time.Second).Format(time.RFC3339)), fb, "", "ci-github", "ci-github"},
		{"zero completedAt (gh's unset value)", failedAt("0001-01-01T00:00:00Z"), fb, "ci-github", "", ""},
		{"fractional seconds", failedAt(now.Add(-1500 * time.Millisecond).Format(time.RFC3339Nano)), fb, "", "ci-github", "ci-github"},
		{"non-UTC offset", failedAt(now.Add(-10 * time.Second).In(time.FixedZone("PST", -8*3600)).Format(time.RFC3339)), fb, "", "ci-github", "ci-github"},
		{"non-UTC offset, grace over", failedAt(now.Add(-3 * time.Minute).In(time.FixedZone("PST", -8*3600)).Format(time.RFC3339)), fb, "ci-github", "", ""},
		{"old failure + fresh success: timed from the failure", ago(3*time.Minute) + `,{"name":"ci-github","status":"COMPLETED","conclusion":"SUCCESS","completedAt":"` + now.Format(time.RFC3339) + `"}`, fb, "ci-github", "", ""},
		{"fresh failure + malformed duplicate: valid failure counts", ago(2*time.Second) + "," + failedAt("garbage"), fb, "", "ci-github", "ci-github"},
		{"AC-7 duplicates: latest instance wins", ago(3*time.Minute) + "," + ago(2*time.Second), fb, "", "ci-github", "ci-github"},
		{"AC-8 another red check stays final", ago(2*time.Second) + "," + lintRed, fb, "lint", "ci-github", ""},
		{"fallback present and green: unchanged", ago(2*time.Second) + "," + ciOK, fb, "", "", ""},
		{"fallback present and red: unchanged", ago(2*time.Second) + `,{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}`, fb, "ci-github,ci", "", ""},
		{"StatusContext primary has no timestamp", `{"context":"ci-github","state":"FAILURE"}`, fb, "ci-github", "", ""},
	}
	for _, c := range cases {
		var i PRInfo
		if err := json.Unmarshal([]byte(`{"statusCheckRollup":[`+c.checks+`]}`), &i); err != nil {
			t.Fatal(err)
		}
		bad, pend := i.Verdict(c.fb)
		if strings.Join(bad, ",") != c.bad || strings.Join(pend, ",") != c.pend {
			t.Errorf("%s: bad=%v pend=%v, want bad=[%s] pend=[%s]", c.name, bad, pend, c.bad, c.pend)
		}
		if got := strings.Join(i.PendingWith(c.fb), ","); got != c.pendingWith {
			t.Errorf("%s: PendingWith=%q, want %q", c.name, got, c.pendingWith)
		}
	}
}

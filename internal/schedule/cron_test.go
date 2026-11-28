package schedule

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func ts(s string) time.Time {
	t, err := time.Parse("2006-01-02T15:04Z", s)
	if err != nil {
		panic(err)
	}
	return t
}

func TestNext(t *testing.T) {
	for _, c := range []struct{ expr, after, want string }{
		{"0 9 * * 1", "2026-11-16T09:00Z", "2026-11-23T09:00Z"},
		{"*/15 * * * *", "2026-11-16T10:07Z", "2026-11-16T10:15Z"},
		{"0 0 29 2 *", "2026-03-01T00:00Z", "2028-02-29T00:00Z"},
		{"10-20/5 1,2 * * *", "2026-11-16T01:10Z", "2026-11-16T01:15Z"},
	} {
		s, err := Parse(c.expr)
		if err != nil {
			t.Fatalf("%s: %v", c.expr, err)
		}
		got, ok := s.Next(ts(c.after))
		if !ok || !got.Equal(ts(c.want)) {
			t.Errorf("%s after %s = %v,%v want %s", c.expr, c.after, got, ok, c.want)
		}
	}
}

func TestInvalid(t *testing.T) {
	for _, e := range []string{"0 0 31 2 *", "0 0 * * * *", "60 * * * *", "a * * * *", "*/0 * * * *", "5-1 * * * *", "* * * * 7", ""} {
		_, err := Parse(e)
		var ee *efkerr.Error
		if !errors.As(err, &ee) || ee.Code != "SCHEDULE_INVALID" || ee.Remediation == "" {
			t.Errorf("%q: got %v", e, err)
		}
	}
}

func TestDomDowRule(t *testing.T) {
	tue, mon := ts("2026-12-01T00:00Z"), ts("2026-12-07T00:00Z")
	for _, c := range []struct {
		expr     string
		tue, mon bool
	}{
		{"0 0 1 * 1", true, true},
		{"0 0 1 * *", true, false},
		{"0 0 * * 1", false, true},
	} {
		s, err := Parse(c.expr)
		if err != nil {
			t.Fatal(err)
		}
		for _, x := range []struct {
			at   time.Time
			want bool
		}{{tue, c.tue}, {mon, c.mon}} {
			got, _ := s.Next(x.at.Add(-time.Minute))
			if got.Equal(x.at) != x.want {
				t.Errorf("%s at %s: next=%s want match=%v", c.expr, x.at, got, x.want)
			}
		}
	}
}

func TestNextIn(t *testing.T) {
	la, err := time.LoadLocation("America/Los_Angeles")
	if err != nil {
		t.Skip(err)
	}
	for _, c := range []struct{ expr, after, want string }{
		{"0 9 * * 1", "2026-11-18T12:00Z", "2026-11-23T17:00Z"},
		{"30 2 * * *", "2026-03-08T00:00Z", "2026-03-09T09:30Z"}, // 02:30 on 8 Mar does not exist
		{"30 1 * * *", "2026-11-01T08:00Z", "2026-11-01T08:30Z"},
		{"30 1 * * *", "2026-11-01T08:30Z", "2026-11-02T09:30Z"},
		{"30 1 * * *", "2026-11-01T09:30Z", "2026-11-02T09:30Z"},
	} {
		s, err := Parse(c.expr)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := s.NextIn(ts(c.after), la)
		if !ok || !got.Equal(ts(c.want)) || got.Location() != time.UTC {
			t.Errorf("%s after %s: got %v, want %s", c.expr, c.after, got, c.want)
		}
	}
}

// predictFirings reads a Describe text back into the UTC slots it promises in
// [from, to). It reports false for text it cannot read (raw cron).
func predictFirings(text string, from, to time.Time) ([]time.Time, bool) {
	var hr, min int
	var day func(time.Time) bool
	if text == "Every hour" {
		hr = -1
		day = func(time.Time) bool { return true }
	} else {
		prefix, clock, ok := strings.Cut(text, " at ")
		if !ok {
			return nil, false
		}
		if _, err := fmt.Sscanf(clock, "%02d:%02d", &hr, &min); err != nil || len(clock) != 5 {
			return nil, false
		}
		var dom int
		switch {
		case prefix == "Every day":
			day = func(time.Time) bool { return true }
		case prefix == "Every weekday (Mon–Fri)":
			day = func(d time.Time) bool { return d.Weekday() != time.Saturday && d.Weekday() != time.Sunday }
		case strings.HasPrefix(prefix, "On day "):
			if n, err := fmt.Sscanf(prefix, "On day %d of every month", &dom); n != 1 || err != nil {
				return nil, false
			}
			day = func(d time.Time) bool { return d.Day() == dom }
		case strings.HasPrefix(prefix, "Every "):
			days := map[time.Weekday]bool{}
			for _, n := range strings.FieldsFunc(strings.ReplaceAll(strings.TrimPrefix(prefix, "Every "), " and ", ","), func(r rune) bool { return r == ',' }) {
				found := false
				for i, w := range weekdayNames {
					if strings.TrimSpace(n) == w {
						days[time.Weekday(i)], found = true, true
					}
				}
				if !found {
					return nil, false
				}
			}
			day = func(d time.Time) bool { return days[d.Weekday()] }
		default:
			return nil, false
		}
	}
	var out []time.Time
	for d := from; d.Before(to); d = d.AddDate(0, 0, 1) {
		if !day(d) {
			continue
		}
		if hr < 0 {
			for h := 0; h < 24; h++ {
				out = append(out, d.Add(time.Duration(h)*time.Hour))
			}
			continue
		}
		out = append(out, d.Add(time.Duration(hr)*time.Hour+time.Duration(min)*time.Minute))
	}
	return out, true
}

// Every described schedule fires exactly on the days and times its text names.
func TestDescribeMatchesNext(t *testing.T) {
	// Jan-Feb 2028: a 31-day month, a leap February, every weekday.
	from, to := ts("2028-01-01T00:00Z"), ts("2028-03-01T00:00Z")
	described := 0
	for _, mi := range []string{"0", "45", "*", "*/60"} {
		for _, h := range []string{"9", "*", "*/24", "23"} {
			for _, dom := range []string{"*", "1", "15", "29", "31", "*/31", "*/45", "*/1", "*/2", "*/16", "31/31", "1-31", "1,15", "1-1"} {
				for _, mon := range []string{"*", "1", "*/1"} {
					for _, dow := range []string{"*", "*/1", "*/2", "*/7", "0", "1", "1-5", "1-5/2", "0-6", "0,6", "1,3,5", "*/6"} {
						expr := strings.Join([]string{mi, h, dom, mon, dow}, " ")
						s, err := Parse(expr)
						if err != nil {
							continue
						}
						text := s.Describe(expr)
						if text == expr {
							continue
						}
						described++
						want, ok := predictFirings(text, from, to)
						if !ok {
							t.Errorf("%s: Describe gave unreadable text %q", expr, text)
							continue
						}
						var got []time.Time
						for at := from.Add(-time.Minute); ; {
							next, ok := s.Next(at)
							if !ok || !next.Before(to) {
								break
							}
							got = append(got, next)
							at = next
						}
						if fmt.Sprint(got) != fmt.Sprint(want) {
							t.Errorf("%s: text %q promises %d slots, Next fires %d (first got %v, first want %v)",
								expr, text, len(want), len(got), first(got), first(want))
						}
					}
				}
			}
		}
	}
	if described < 100 {
		t.Fatalf("only %d expressions were described; the generator lost coverage", described)
	}
}

func first(ts []time.Time) any {
	if len(ts) == 0 {
		return "none"
	}
	return ts[0]
}

func TestDescribe(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		// Shapes described before weekday lists: unchanged.
		{"0 9 * * 1", "Every Monday at 09:00"},
		{"0 * * * *", "Every hour"},
		{"30 7 * * *", "Every day at 07:30"},
		{"0 8 15 * *", "On day 15 of every month at 08:00"},
		{"*/5 * * * *", "*/5 * * * *"},
		{"0 0 * * 0", "Every Sunday at 00:00"},
		{"59 23 * * 6", "Every Saturday at 23:59"},
		// Weekday ranges and day-of-week lists.
		{"30 8 * * 1-5", "Every weekday (Mon–Fri) at 08:30"},
		{"0 9 * * 1,2,3,4,5", "Every weekday (Mon–Fri) at 09:00"},
		{"0 9 * * 5,4,3,2,1", "Every weekday (Mon–Fri) at 09:00"},
		{"0 9 * * 1,3,5", "Every Monday, Wednesday and Friday at 09:00"},
		{"0 9 * * 1-5/2", "Every Monday, Wednesday and Friday at 09:00"},
		{"0 9 * * 1,5", "Every Monday and Friday at 09:00"},
		{"0 10 * * 0,6", "Every Saturday and Sunday at 10:00"},
		{"0 10 * * 6,0", "Every Saturday and Sunday at 10:00"},
		{"0 10 * * 0-5", "Every Monday, Tuesday, Wednesday, Thursday, Friday and Sunday at 10:00"},
		{"0 10 * * 2-6", "Every Tuesday, Wednesday, Thursday, Friday and Saturday at 10:00"},
		{"15 6 * * 0-6", "Every day at 06:15"},
		// Unsupported shapes keep the raw cron.
		{"0 9 1 * 1-5", "0 9 1 * 1-5"},
		{"0 9 * 6 1-5", "0 9 * 6 1-5"},
		{"0,30 9 * * 1-5", "0,30 9 * * 1-5"},
		{"0 9-17 * * 1-5", "0 9-17 * * 1-5"},
		{"0 9 * * */2", "0 9 * * */2"},
		// A '*'-prefixed day-of-month step leaves the day unrestricted (fires
		// daily), even when its mask holds one value.
		{"0 9 */31 * *", "0 9 */31 * *"},
		{"0 9 */45 * *", "0 9 */45 * *"},
		{"0 9 */1 * *", "0 9 */1 * *"},
		{"0 9 */31 * 1", "0 9 */31 * 1"},
		{"0 9 31/31 * *", "On day 31 of every month at 09:00"},
		{"bad", "bad"},
	} {
		if got := Describe(c.in); got != c.want {
			t.Errorf("%s: got %q want %q", c.in, got, c.want)
		}
	}
}

package schedule

import (
	"errors"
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

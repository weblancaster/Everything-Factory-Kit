// Package schedule parses 5-field UTC cron expressions.
package schedule

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Schedule is a parsed cron expression (UTC).
type Schedule struct {
	minute, hour, dom, month, dow uint64
	domRestricted, dowRestricted  bool
}

type bounds struct {
	name     string
	min, max int
}

var fieldBounds = [5]bounds{{"minute", 0, 59}, {"hour", 0, 23}, {"day-of-month", 1, 31}, {"month", 1, 12}, {"day-of-week", 0, 6}}

func invalid(format string, a ...any) error {
	return efkerr.New("SCHEDULE_INVALID", fmt.Sprintf(format, a...))
}

// Parse parses "minute hour dom month dow".
func Parse(expr string) (Schedule, error) {
	f := strings.Fields(expr)
	if len(f) != 5 {
		return Schedule{}, invalid("cron %q has %d fields, want 5", expr, len(f))
	}
	var masks [5]uint64
	for i, tok := range f {
		m, err := parseField(tok, fieldBounds[i])
		if err != nil {
			return Schedule{}, err
		}
		masks[i] = m
	}
	s := Schedule{
		minute: masks[0], hour: masks[1], dom: masks[2], month: masks[3], dow: masks[4],
		domRestricted: !strings.HasPrefix(f[2], "*"),
		dowRestricted: !strings.HasPrefix(f[4], "*"),
	}
	// Reference spans a leap year, so Feb 29 schedules are accepted.
	ref := time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC).Add(-time.Minute)
	if _, ok := s.Next(ref); !ok {
		return Schedule{}, invalid("cron %q never fires within 5 years", expr)
	}
	return s, nil
}

func parseField(tok string, b bounds) (uint64, error) {
	var mask uint64
	for _, part := range strings.Split(tok, ",") {
		rng, stepStr, hasStep := strings.Cut(part, "/")
		step := 1
		if hasStep {
			n, err := strconv.Atoi(stepStr)
			if err != nil || n < 1 {
				return 0, invalid("%s: bad step %q", b.name, stepStr)
			}
			step = n
		}
		lo, hi := b.min, b.max
		if rng != "*" {
			a, z, isRange := strings.Cut(rng, "-")
			var err error
			if lo, err = parseNum(a, b); err != nil {
				return 0, err
			}
			hi = lo
			if isRange {
				if hi, err = parseNum(z, b); err != nil {
					return 0, err
				}
			} else if hasStep {
				hi = b.max
			}
			if lo > hi {
				return 0, invalid("%s: range %q is backwards", b.name, rng)
			}
		}
		for v := lo; v <= hi; v += step {
			mask |= 1 << uint(v)
		}
	}
	return mask, nil
}

func parseNum(s string, b bounds) (int, error) {
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0, invalid("%s: %q is not a number", b.name, s)
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, invalid("%s: %q is not a number", b.name, s)
	}
	if n < b.min || n > b.max {
		return 0, invalid("%s: %d out of range %d-%d", b.name, n, b.min, b.max)
	}
	return n, nil
}

func has(mask uint64, v int) bool { return mask&(1<<uint(v)) != 0 }

func (s Schedule) dayMatches(d time.Time) bool {
	if !has(s.month, int(d.Month())) {
		return false
	}
	domOK, dowOK := has(s.dom, d.Day()), has(s.dow, int(d.Weekday()))
	if s.domRestricted && s.dowRestricted {
		return domOK || dowOK
	}
	if s.domRestricted {
		return domOK
	}
	if s.dowRestricted {
		return dowOK
	}
	return true
}

// Next returns the first slot strictly after `after` (minute precision, UTC),
// searching at most 5 years ahead.
func (s Schedule) Next(after time.Time) (time.Time, bool) {
	t := after.UTC().Truncate(time.Minute).Add(time.Minute)
	limit := t.AddDate(5, 0, 0)
	day := time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
	for ; day.Before(limit); day = day.AddDate(0, 0, 1) {
		if !s.dayMatches(day) {
			continue
		}
		for h := 0; h < 24; h++ {
			if !has(s.hour, h) {
				continue
			}
			for m := 0; m < 60; m++ {
				if !has(s.minute, m) {
					continue
				}
				c := day.Add(time.Duration(h)*time.Hour + time.Duration(m)*time.Minute)
				if !c.Before(t) && c.Before(limit) {
					return c, true
				}
			}
		}
	}
	return time.Time{}, false
}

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
func (s Schedule) Next(after time.Time) (time.Time, bool) { return s.NextIn(after, time.UTC) }

// NextIn evaluates the fields in loc and returns the first slot strictly after
// `after` as a UTC instant. Slots inside a spring-forward gap are skipped; in a
// fall-back repeated hour only the earlier instant is a slot.
func (s Schedule) NextIn(after time.Time, loc *time.Location) (time.Time, bool) {
	if loc == nil {
		loc = time.UTC
	}
	t := after.UTC().Truncate(time.Minute).Add(time.Minute)
	limit := t.AddDate(5, 0, 0)
	lt := t.In(loc)
	day := time.Date(lt.Year(), lt.Month(), lt.Day(), 0, 0, 0, 0, time.UTC)
	for ; day.Before(limit.Add(48 * time.Hour)); day = day.AddDate(0, 0, 1) {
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
				c := time.Date(day.Year(), day.Month(), day.Day(), h, m, 0, 0, loc)
				if c.Hour() != h || c.Minute() != m {
					continue // spring-forward gap
				}
				if e := c.Add(-time.Hour); e.Hour() == h && e.Minute() == m && e.Day() == c.Day() {
					c = e // fall-back overlap: canonical is the earlier instant
				}
				if u := c.UTC(); !u.Before(t) && u.Before(limit) {
					return u, true
				}
			}
		}
	}
	return time.Time{}, false
}

var weekdayNames = [7]string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}

// Day-of-week masks (bit 0 is Sunday).
const (
	monToFri uint64 = 0b0111110
	allDays  uint64 = 0b1111111
)

// dayList names the days in a non-empty day-of-week mask, Monday first:
// "Monday", "Monday and Friday", "Monday, Wednesday and Friday".
func dayList(mask uint64) string {
	var names []string
	for _, d := range [7]int{1, 2, 3, 4, 5, 6, 0} {
		if has(mask, d) {
			names = append(names, weekdayNames[d])
		}
	}
	if len(names) == 1 {
		return names[0]
	}
	return strings.Join(names[:len(names)-1], ", ") + " and " + names[len(names)-1]
}

// single returns the only value set in mask, if exactly one.
func single(mask uint64) (int, bool) {
	if mask == 0 || mask&(mask-1) != 0 {
		return 0, false
	}
	for v := 0; v < 64; v++ {
		if has(mask, v) {
			return v, true
		}
	}
	return 0, false
}

// Describe returns plain English for common shapes; otherwise the cron text.
func Describe(expr string) string {
	s, err := Parse(expr)
	if err != nil {
		return expr
	}
	return s.Describe(expr)
}

// Describe returns plain English for common shapes; otherwise expr unchanged.
// Described: every hour; a fixed time every day, on a set of weekdays (any
// day-of-week field without a leading '*', steps such as 1-5/2 included), or
// on one restricted day of the month. Anything else keeps the cron text:
// several times, a month field, both day fields, or a day field that starts
// with '*' but is not '*' alone (*/31 leaves the day unrestricted, so it fires
// daily however few values its step selects).
func (s Schedule) Describe(expr string) string {
	f := strings.Fields(expr)
	if len(f) != 5 {
		return expr
	}
	min, minOK := single(s.minute)
	hr, hrOK := single(s.hour)
	allMonths := f[3] == "*"
	switch {
	case f[0] == "0" && f[1] == "*" && f[2] == "*" && allMonths && f[4] == "*":
		return "Every hour"
	case !minOK || !hrOK || !allMonths:
		return expr
	}
	at := fmt.Sprintf("at %02d:%02d", hr, min)
	switch {
	case f[2] == "*" && f[4] == "*":
		return "Every day " + at
	case f[2] == "*" && !s.dowRestricted:
		return expr
	case f[2] == "*":
		switch s.dow {
		case allDays:
			return "Every day " + at
		case monToFri:
			return "Every weekday (Mon–Fri) " + at
		}
		return "Every " + dayList(s.dow) + " " + at
	case f[4] == "*" && s.domRestricted:
		if d, ok := single(s.dom); ok {
			return fmt.Sprintf("On day %d of every month %s", d, at)
		}
	}
	return expr
}

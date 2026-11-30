// Package routine parses and validates routine files: a recurring plan template (cron schedule in
// an IANA zone + tasks) that a human approves once. Kernel-light: no store or CLI imports.
package routine

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/schedule"
)

// MaxFileBytes caps a routine file (stdin included).
const MaxFileBytes = 64 << 10

var idRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// File is the routine file: {id, schedule, timezone?, tier, tasks, title?, context?}. JSON and YAML
// both parse.
type File struct {
	ID       string      `yaml:"id" json:"id"`
	Schedule string      `yaml:"schedule" json:"schedule"`
	Timezone string      `yaml:"timezone,omitempty" json:"timezone,omitempty"`
	Tier     string      `yaml:"tier,omitempty" json:"tier,omitempty"`
	Tasks    []plan.Task `yaml:"tasks" json:"tasks"`
	// Title and Context go into every plan the routine fires. Omitted when empty, so a file without
	// them keeps its canonical bytes, sha256 and approval token.
	Title   string `yaml:"title,omitempty" json:"title,omitempty"`
	Context string `yaml:"context,omitempty" json:"context,omitempty"`
	// Precheck is a shell command run before each fresh firing: exit 0 fires, exit 1 skips the
	// slot, anything else is a failed precheck. PrecheckTimeout is a Go duration (default 60s,
	// applied at fire time, never written here, so a routine without them keeps its canonical
	// bytes, sha256 and approval token).
	Precheck        string `yaml:"precheck,omitempty" json:"precheck,omitempty"`
	PrecheckTimeout string `yaml:"precheck_timeout,omitempty" json:"precheck_timeout,omitempty"`
}

// MaxPrecheckBytes caps a precheck command, so the routine event and the `efk pending` line stay bounded.
const MaxPrecheckBytes = 1024

// MaxPrecheckTimeout is the longest allowed precheck_timeout: a precheck runs inside the daemon's tick.
const MaxPrecheckTimeout = 2 * time.Minute

// DefaultPrecheckTimeout applies at fire time when precheck_timeout is empty.
const DefaultPrecheckTimeout = 60 * time.Second

// PrecheckLimit is the timeout a firing gives f's precheck: precheck_timeout, else the default.
func PrecheckLimit(f File) time.Duration {
	if d, err := time.ParseDuration(f.PrecheckTimeout); err == nil && d > 0 {
		return d
	}
	return DefaultPrecheckTimeout
}

func invalid(format string, a ...any) error {
	return efkerr.New("ROUTINE_INVALID", fmt.Sprintf(format, a...))
}

// Roles tells Parse about a role: whether the applied config has it and whether it is a
// producer (stage PRODUCE or the legacy empty stage, as plan tasks treat it).
type Roles func(role string) (exists, producer bool)

// Parse validates body and returns the normalised file: zone defaulted to the machine zone, tier
// to AUTO, every task's role filled from defaultRole. Errors: ROUTINE_INVALID, SCHEDULE_INVALID.
func Parse(body []byte, defaultRole string, roles Roles) (File, error) {
	var f File
	if len(body) > MaxFileBytes {
		return f, invalid("routine file is larger than %d KB", MaxFileBytes>>10)
	}
	dec := yaml.NewDecoder(bytes.NewReader(body))
	dec.KnownFields(true)
	if err := dec.Decode(&f); err != nil {
		return f, invalid("routine file: %v", err)
	}
	if !idRe.MatchString(f.ID) {
		return f, invalid("routine id %q: use letters, digits, - or _", f.ID)
	}
	if _, err := schedule.Parse(f.Schedule); err != nil {
		return f, err
	}
	if f.Timezone == "" {
		f.Timezone = schedule.LocalZone()
	}
	if _, err := schedule.ValidZone(f.Timezone); err != nil {
		return f, err
	}
	if f.Tier == "" {
		f.Tier = "AUTO"
	}
	if len(f.Precheck) > MaxPrecheckBytes {
		return f, invalid("precheck is %d bytes; at most %d", len(f.Precheck), MaxPrecheckBytes)
	}
	if strings.ContainsRune(f.Precheck, 0) {
		return f, invalid("precheck contains a NUL byte")
	}
	if f.PrecheckTimeout != "" {
		d, err := time.ParseDuration(f.PrecheckTimeout)
		if err != nil || d <= 0 || d > MaxPrecheckTimeout {
			return f, invalid("precheck_timeout %q: use a positive duration of at most %s, such as 30s", f.PrecheckTimeout, MaxPrecheckTimeout)
		}
	}
	for _, t := range f.Tasks {
		for _, d := range t.DependsOn {
			if strings.Contains(d, ".") {
				return f, invalid("task %s: depends_on %q: a routine task may only depend on tasks of the same routine (use the bare task id)", t.ID, d)
			}
		}
	}
	raw, _ := json.Marshal(plan.Plan{ID: f.ID, Tier: f.Tier, Tasks: f.Tasks})
	p, err := plan.Parse(f.ID+".yaml", raw, defaultRole)
	if err != nil {
		var ee *efkerr.Error
		if e, ok := err.(*efkerr.Error); ok {
			ee = e
			return f, invalid("%s", ee.Message)
		}
		return f, invalid("%v", err)
	}
	for _, t := range p.Tasks {
		exists, producer := roles(t.Role)
		switch {
		case !exists:
			return f, invalid("task %s: role %q is not in the applied config", t.ID, t.Role)
		case !producer:
			return f, invalid("task %s: role %q is not a producer role (stage PRODUCE); routines queue producer tasks only", t.ID, t.Role)
		}
	}
	f.Tasks = p.Tasks
	return f, nil
}

// Canonical is the blob body of f.
func Canonical(f File) []byte {
	b, _ := json.Marshal(f)
	return b
}

// Template is the plan a firing queues: f's title, context and tasks under planID.
func Template(f File, planID string) plan.Plan {
	return plan.Plan{ID: planID, Title: f.Title, Context: f.Context, Tier: f.Tier, Tasks: f.Tasks}
}

const stamp = "20060102T1504"

// PlanID is the id of the plan the firing for slot due queues: <routine>-<YYYYMMDDTHHMM> in UTC.
func PlanID(routineID string, due time.Time) string {
	return routineID + "-" + due.UTC().Format(stamp)
}

// DueOf parses a plan id made by PlanID for routineID.
func DueOf(routineID, planID string) (time.Time, bool) {
	rest, ok := strings.CutPrefix(planID, routineID+"-")
	if !ok || len(rest) != len(stamp) {
		return time.Time{}, false
	}
	t, err := time.ParseInLocation(stamp, rest, time.UTC)
	return t, err == nil
}

// NextAfter is the first slot strictly after unix time after.
func NextAfter(s schedule.Schedule, loc *time.Location, after int64) (time.Time, bool) {
	return s.NextIn(time.Unix(after, 0).UTC(), loc)
}

// LatestDue is the latest slot in (after, now]: missed slots collapse to it. ok is false when
// none is due yet.
func LatestDue(s schedule.Schedule, loc *time.Location, after int64, now time.Time) (time.Time, bool) {
	var last time.Time
	cur := time.Unix(after, 0).UTC()
	for i := 0; i < 1_000_000; i++ {
		n, ok := s.NextIn(cur, loc)
		if !ok || n.After(now) {
			break
		}
		last, cur = n, n
	}
	return last, !last.IsZero()
}

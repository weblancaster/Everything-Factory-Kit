package harness

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Cooldown bounds. An explicit retry-after or reset time is clamped to [MinCooldown, MaxCooldown];
// with none, the wait is BaseCooldown doubled per consecutive counted throttle, capped at MaxCooldown.
const (
	MinCooldown  = time.Minute
	MaxCooldown  = 5 * time.Hour
	BaseCooldown = 15 * time.Minute
	// ThrottleLines is how many trailing non-empty worker.log lines are searched for a signature.
	ThrottleLines = 20
)

// Throttle is a detected provider rate or quota limit.
type Throttle struct {
	// Reason names the signature that matched (never log text).
	Reason string
	// Explicit is the wait the log asked for (retry-after, "try again in", a reset time); 0 = none.
	Explicit time.Duration
}

// signature is one case-insensitive rate-limit marker.
type signature struct {
	reason string
	re     *regexp.Regexp
}

func sig(reason, expr string) signature {
	return signature{reason, regexp.MustCompile(`(?i)` + expr)}
}

// common signatures: every provider's rate or quota refusal shows up as one of these.
var commonSignatures = []signature{
	sig("http 429", `(?:status|http|code|error|statuscode)[^0-9\n]{0,12}\b429\b|\b429\s+too many`),
	sig("rate limit", `rate[ _-]?limit`),
	sig("rate_limit_exceeded", `rate_limit_exceeded`),
	sig("too many requests", `too many requests`),
	sig("quota exceeded", `quota[ _]exceeded|exceeded[^\n]{0,30}quota`),
	sig("usage limit", `usage[ _]limit`),
	sig("resource_exhausted", `resource_exhausted`),
	sig("overloaded_error", `overloaded_error`),
}

// adapterSignatures add each adapter's own wording on top of commonSignatures. All five adapters
// have an entry, so adding an adapter without deciding its signatures fails TestThrottleCoversAdapters.
var adapterSignatures = map[string][]signature{
	"claude-code": {sig("claude limit reached", `(?:5-hour|weekly|session) limit reached`), sig("claude limit", `claude ai usage limit`)},
	"codex":       {sig("codex usage limit", `you've hit your usage limit`), sig("insufficient_quota", `insufficient_quota`)},
	"pi":          {sig("pi provider overloaded", `overloaded`)},
	"hermes":      {sig("hermes provider limit", `provider (?:is )?rate[- ]limited`)},
	"antigravity": {sig("antigravity quota", `model quota|quota will reset`)},
}

// LastLines returns the last n non-empty lines of s, joined by newlines.
func LastLines(s string, n int) string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, n)
	for i := len(lines) - 1; i >= 0 && len(out) < n; i-- {
		if strings.TrimSpace(lines[i]) != "" {
			out = append(out, lines[i])
		}
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return strings.Join(out, "\n")
}

// DetectThrottle reports whether a finished run was stopped by a provider rate or quota limit.
// It triggers only when the worker exited non-zero, wrote no result.json, and a signature of the
// adapter (harnessID; an unknown id gets the common set) matches within the last ThrottleLines
// non-empty lines of its log. now anchors an absolute reset time in the log.
func DetectThrottle(harnessID string, exitCode int, resultWritten bool, log string, now time.Time) (Throttle, bool) {
	if exitCode == 0 || resultWritten {
		return Throttle{}, false
	}
	tail := LastLines(log, ThrottleLines)
	sigs := append(append([]signature(nil), commonSignatures...), adapterSignatures[harnessID]...)
	for _, s := range sigs {
		if s.re.MatchString(tail) {
			return Throttle{Reason: s.reason, Explicit: parseWait(tail, now)}, true
		}
	}
	return Throttle{}, false
}

var (
	reRetryAfter = regexp.MustCompile(`(?i)retry[-_ ]after["':= ]+(\d+)\b`)
	reRetryIn    = regexp.MustCompile(`(?i)(?:retry|try again|resets?|available again)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,and]*)+)`)
	reDurTok     = regexp.MustCompile(`(?i)(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b`)
	reResetAt    = regexp.MustCompile(`(?i)reset(?:s|_at)?(?:\s+at)?["':= ]+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2})|\d{10})\b`)
)

// parseWait extracts the longest wait the log asks for, 0 when it names none.
func parseWait(tail string, now time.Time) time.Duration {
	var best time.Duration
	keep := func(d time.Duration) {
		if d > best {
			best = d
		}
	}
	for _, m := range reRetryAfter.FindAllStringSubmatch(tail, -1) {
		if n, err := strconv.ParseInt(m[1], 10, 64); err == nil && n > 0 && n < 1<<31 {
			keep(time.Duration(n) * time.Second)
		}
	}
	for _, m := range reRetryIn.FindAllStringSubmatch(tail, -1) {
		var d time.Duration
		for _, t := range reDurTok.FindAllStringSubmatch(m[1], -1) {
			f, err := strconv.ParseFloat(t[1], 64)
			if err != nil {
				continue
			}
			switch strings.ToLower(t[2])[0] {
			case 'h':
				d += time.Duration(f * float64(time.Hour))
			case 'm':
				d += time.Duration(f * float64(time.Minute))
			default:
				d += time.Duration(f * float64(time.Second))
			}
		}
		keep(d)
	}
	for _, m := range reResetAt.FindAllStringSubmatch(tail, -1) {
		var at time.Time
		if n, err := strconv.ParseInt(m[1], 10, 64); err == nil && len(m[1]) == 10 {
			at = time.Unix(n, 0)
		} else if t, err := time.Parse(time.RFC3339, m[1]); err == nil {
			at = t
		}
		if !at.IsZero() {
			keep(at.Sub(now))
		}
	}
	return best
}

// ClampWait clamps an explicit wait to [MinCooldown, MaxCooldown]; capped says it reached the cap.
func ClampWait(d time.Duration) (wait time.Duration, capped bool) {
	switch {
	case d >= MaxCooldown:
		return MaxCooldown, true
	case d < MinCooldown:
		return MinCooldown, false
	}
	return d, false
}

// Backoff is the wait of the consecutive-th counted throttle (1-based) when the log named none:
// BaseCooldown * 2^(consecutive-1), capped at MaxCooldown (15m, 30m, 1h, 2h, 4h, 5h, 5h, ...).
func Backoff(consecutive int) (wait time.Duration, capped bool) {
	if consecutive < 1 {
		consecutive = 1
	}
	if consecutive > 8 { // 15m * 2^7 is far past the cap; avoids overflow
		return MaxCooldown, true
	}
	return ClampWait(BaseCooldown << (consecutive - 1))
}

// Wait is how long the key cools after this throttle, which is the consecutive-th counted one.
func (t Throttle) Wait(consecutive int) (time.Duration, bool) {
	if t.Explicit > 0 {
		return ClampWait(t.Explicit)
	}
	return Backoff(consecutive)
}

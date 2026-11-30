package harness

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

var t0 = time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)

func TestThrottleCoversAdapters(t *testing.T) {
	for _, id := range IDs() {
		if len(adapterSignatures[id]) == 0 {
			t.Errorf("adapter %s has no throttle signatures", id)
		}
	}
	for id := range adapterSignatures {
		if _, err := Get(id); err != nil {
			t.Errorf("signatures for unknown adapter %s", id)
		}
	}
}

func TestDetectThrottleSignatures(t *testing.T) {
	for _, line := range []string{
		"Error: HTTP 429 from api.example.com",
		"status: 429",
		"429 Too Many Requests",
		"You hit a RATE LIMIT",
		"error code: rate_limit_exceeded",
		"Too Many Requests",
		"Quota exceeded for metric generate_content",
		"Claude usage limit reached",
		"google.rpc: RESOURCE_EXHAUSTED",
		`{"type":"error","error":{"type":"overloaded_error"}}`,
	} {
		for _, id := range IDs() {
			if _, ok := DetectThrottle(id, 1, false, "start\n"+line+"\n", t0); !ok {
				t.Errorf("%s: %q did not match", id, line)
			}
		}
	}
	for _, line := range []string{"compiled 4290 files", "port 4291 open", "all good", "retrying build"} {
		if _, ok := DetectThrottle("pi", 1, false, line, t0); ok {
			t.Errorf("%q matched", line)
		}
	}
	// each adapter's own wording
	for id, line := range map[string]string{
		"claude-code": "5-hour limit reached", "codex": "You've hit your usage limit", "pi": "provider overloaded",
		"hermes": "provider is rate-limited", "antigravity": "model quota will reset soon",
	} {
		if _, ok := DetectThrottle(id, 1, false, line, t0); !ok {
			t.Errorf("%s: %q did not match", id, line)
		}
	}
}

func TestDetectThrottleTriggerConditions(t *testing.T) {
	log := "HTTP 429 too many requests\n"
	if _, ok := DetectThrottle("pi", 0, false, log, t0); ok {
		t.Error("exit 0 triggered")
	}
	if _, ok := DetectThrottle("pi", 1, true, log, t0); ok {
		t.Error("a written result.json triggered")
	}
	if th, ok := DetectThrottle("pi", 1, false, log, t0); !ok || th.Reason == "" || th.Explicit != 0 {
		t.Errorf("throttle = %+v %v", th, ok)
	}
}

func TestDetectThrottleLastTwentyNonEmptyLines(t *testing.T) {
	filler := func(n int) string {
		var b strings.Builder
		for i := range n {
			fmt.Fprintf(&b, "work line %d\n\n", i) // blank lines between do not count
		}
		return b.String()
	}
	// 19 lines after the signature: it is the 20th from the end, so it matches.
	if _, ok := DetectThrottle("pi", 1, false, "429 too many requests\n"+filler(19), t0); !ok {
		t.Error("signature on the 20th non-empty line from the end must match")
	}
	// 20 lines after it: it is the 21st, outside the window.
	if _, ok := DetectThrottle("pi", 1, false, "429 too many requests\n"+filler(20), t0); ok {
		t.Error("signature on the 21st non-empty line from the end must not match")
	}
	if got := LastLines("a\n\n \nb\nc\n", 2); got != "b\nc" {
		t.Errorf("LastLines = %q", got)
	}
}

func TestParseExplicitWait(t *testing.T) {
	for log, want := range map[string]time.Duration{
		"HTTP 429\nRetry-After: 120":                          2 * time.Minute,
		"HTTP 429 retry-after=30":                             30 * time.Second,
		"rate limit; try again in 2h 30m":                     150 * time.Minute,
		"rate limit; resets in 45 minutes":                    45 * time.Minute,
		"quota exceeded, retry in 30s":                        30 * time.Second,
		"usage limit reached, resets at 2026-11-30T15:00:00Z": 3 * time.Hour,
		"usage limit, reset 1796040000":                       time.Unix(1796040000, 0).Sub(t0),
	} {
		th, ok := DetectThrottle("claude-code", 1, false, log, t0)
		if !ok || th.Explicit != want {
			t.Errorf("%q: explicit %v ok=%v, want %v", log, th.Explicit, ok, want)
		}
	}
}

func TestWaitClampAndBackoff(t *testing.T) {
	var got []time.Duration
	var capped []bool
	for n := 1; n <= 7; n++ {
		w, c := Throttle{}.Wait(n)
		got, capped = append(got, w), append(capped, c)
	}
	want := []time.Duration{15 * time.Minute, 30 * time.Minute, time.Hour, 2 * time.Hour, 4 * time.Hour, 5 * time.Hour, 5 * time.Hour}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("backoff %d = %v, want %v", i+1, got[i], want[i])
		}
		if capped[i] != (i >= 5) {
			t.Errorf("backoff %d capped = %v", i+1, capped[i])
		}
	}
	if w, c := Backoff(1000); w != MaxCooldown || !c {
		t.Errorf("Backoff(1000) = %v %v", w, c)
	}
	for in, want := range map[time.Duration]time.Duration{time.Second: time.Minute, 90 * time.Second: 90 * time.Second, 5 * time.Hour: 5 * time.Hour, 48 * time.Hour: 5 * time.Hour} {
		if w, _ := (Throttle{Explicit: in}).Wait(3); w != want {
			t.Errorf("explicit %v clamped to %v, want %v", in, w, want)
		}
	}
	if _, c := (Throttle{Explicit: 6 * time.Hour}).Wait(1); !c {
		t.Error("an explicit wait above the cap is capped")
	}
	if _, c := (Throttle{Explicit: 4 * time.Hour}).Wait(1); c {
		t.Error("an explicit wait below the cap is not capped")
	}
}

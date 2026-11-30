package board

import (
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

var thT0 = time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)

func TestCooldownKey(t *testing.T) {
	for _, c := range []struct{ h, m, want string }{
		{"hermes", "anthropic/claude-x", "hermes/anthropic"},
		{"hermes", "openai/gpt-5", "hermes/openai"},
		{"claude-code", "claude-opus", "claude-code"},
		{"pi", "", "pi"},
		{"pi", "/x", "pi"},
	} {
		if got := CooldownKey(c.h, c.m); got != c.want {
			t.Errorf("CooldownKey(%q,%q) = %q, want %q", c.h, c.m, got, c.want)
		}
	}
}

// applyAll applies events with consecutive seqs; it fails the test on the first error.
func applyAll(t *testing.T, b *Board, evs ...eventlog.Event) {
	t.Helper()
	for _, e := range evs {
		e.Seq = b.HeadSeq + 1
		if err := Apply(b, e); err != nil {
			t.Fatal(err)
		}
	}
}

func claim(task, run, harness, model string, attempt int) eventlog.Event {
	return ev(0, "claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: task, RunID: run, Attempt: attempt}, Harness: harness, Model: model})
}

func throttle(task, run, key string, until time.Time, counted, capped bool) eventlog.Event {
	return ev(0, "harness_throttled", eventlog.ThrottleData{TaskRef: eventlog.TaskRef{TaskID: task, RunID: run}, Key: key, Harness: "hermes", Until: until, Reason: "rate limit", Counted: counted, Capped: capped})
}

func requeueThrottled(task, run string) eventlog.Event {
	return ev(0, "requeued", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: task, RunID: run}, ErrorCode: "HARNESS_THROTTLED"})
}

func TestClaimedRecordsHarnessAndModel(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	applyAll(t, &b, claim("t1", "r1", "hermes", "anthropic/claude-x", 0))
	if tk := b.Tasks["t1"]; tk.Harness != "hermes" || tk.Model != "anthropic/claude-x" {
		t.Fatalf("task = %+v", tk)
	}
}

// N throttles leave Attempt, and so retries.max_attempts, where it was; NoResultCount stays 0.
func TestThrottleRequeuePreservesAttempts(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	for i := range 12 {
		applyAll(t, &b,
			claim("t1", "r", "hermes", "anthropic/m", 0),
			throttle("t1", "r", "hermes/anthropic", thT0.Add(time.Duration(i)*time.Hour), true, false),
			requeueThrottled("t1", "r"))
		if tk := b.Tasks["t1"]; tk.Attempt != 0 || tk.NoResultCount != 0 || tk.Status != StatusQueued || tk.LastError != "HARNESS_THROTTLED" {
			t.Fatalf("after throttle %d: %+v", i+1, tk)
		}
	}
	// A real failure afterwards still counts: attempt 1 of the default max.
	applyAll(t, &b, claim("t1", "r", "hermes", "anthropic/m", 0))
	if b.Tasks["t1"].Attempt != 1 {
		t.Fatalf("attempt = %d, want 1", b.Tasks["t1"].Attempt)
	}
}

func TestThrottleRequeueAttemptFloorsAtZero(t *testing.T) {
	b := boardWithTask(StatusClaimed, 0) // no claim counted it (e.g. an imported claim)
	applyAll(t, &b, requeueThrottled("t1", "r1"))
	if b.Tasks["t1"].Attempt != 0 {
		t.Fatalf("attempt = %d", b.Tasks["t1"].Attempt)
	}
}

func TestNoResultStillCounts(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	applyAll(t, &b, claim("t1", "r", "pi", "m", 0), ev(0, "requeued", eventlog.RunData{TaskRef: task("t1"), ErrorCode: "NO_RESULT"}))
	if tk := b.Tasks["t1"]; tk.Attempt != 1 || tk.NoResultCount != 1 {
		t.Fatalf("%+v", tk)
	}
}

func TestThrottleCountedUpdatesCooldown(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	k := "hermes/anthropic"
	applyAll(t, &b, throttle("t1", "r", k, thT0.Add(15*time.Minute), true, false))
	cd := b.HarnessCooldowns[k]
	if !cd.Until.Equal(thT0.Add(15*time.Minute)) || cd.Consecutive != 1 || cd.AtCap != 0 || cd.Reason != "rate limit" {
		t.Fatalf("cooldown = %+v", cd)
	}
	applyAll(t, &b, throttle("t1", "r", k, thT0.Add(5*time.Hour), true, true))
	if cd = b.HarnessCooldowns[k]; cd.Consecutive != 2 || cd.AtCap != 1 || !cd.Until.Equal(thT0.Add(5*time.Hour)) {
		t.Fatalf("cooldown = %+v", cd)
	}
	applyAll(t, &b, throttle("t1", "r", k, thT0.Add(5*time.Hour), true, true))
	if cd = b.HarnessCooldowns[k]; cd.AtCap != 2 || cd.Consecutive != 3 {
		t.Fatalf("cooldown = %+v", cd)
	}
	// A counted throttle that is not capped resets AtCap (Consecutive keeps climbing).
	applyAll(t, &b, throttle("t1", "r", k, thT0.Add(time.Hour), true, false))
	if cd = b.HarnessCooldowns[k]; cd.AtCap != 0 || cd.Consecutive != 4 {
		t.Fatalf("cooldown = %+v", cd)
	}
}

// Several same-key throttles inside one window: only the first is counted; the rest change nothing.
func TestThrottleBurstCountsOnce(t *testing.T) {
	b := New()
	k := "hermes/anthropic"
	for _, id := range []string{"a", "b", "c", "d"} {
		b.Tasks[id] = &Task{TaskID: id, Status: StatusClaimed, Attempt: 1}
	}
	applyAll(t, &b, throttle("a", "ra", k, thT0.Add(15*time.Minute), true, false), requeueThrottled("a", "ra"))
	before := b.HarnessCooldowns[k]
	for _, id := range []string{"b", "c", "d"} {
		applyAll(t, &b, throttle(id, "r"+id, k, thT0.Add(15*time.Minute), false, false), requeueThrottled(id, "r"+id))
	}
	if after := b.HarnessCooldowns[k]; after != before || after.Consecutive != 1 {
		t.Fatalf("burst changed the cooldown: %+v -> %+v", before, after)
	}
	for _, id := range []string{"a", "b", "c", "d"} {
		if tk := b.Tasks[id]; tk.Status != StatusQueued || tk.Attempt != 0 {
			t.Fatalf("task %s = %+v", id, tk)
		}
	}
	// An uncounted throttle with no cooldown on record creates none.
	b2 := New()
	applyAll(t, &b2, throttle("a", "r", k, thT0, false, false))
	if len(b2.HarnessCooldowns) != 0 {
		t.Fatalf("uncounted throttle created %v", b2.HarnessCooldowns)
	}
}

func TestThrottleNeedsKey(t *testing.T) {
	b := New()
	e := throttle("a", "r", "", thT0, true, false)
	e.Seq = 1
	if err := Apply(&b, e); err == nil {
		t.Fatal("a throttle with no key applied")
	}
}

// The 5th counted capped throttle parks the task blocked_human; the 4th requeues. Unblocking the
// parked task gives its attempt back.
func TestThrottleParkAtCap(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	k := "pi"
	for i := 1; i <= 4; i++ {
		applyAll(t, &b, claim("t1", "r", "pi", "m", 0), throttle("t1", "r", k, thT0.Add(5*time.Hour), true, true), requeueThrottled("t1", "r"))
		if b.Tasks["t1"].Status != StatusQueued || b.HarnessCooldowns[k].AtCap != i {
			t.Fatalf("throttle %d: %+v %+v", i, b.Tasks["t1"], b.HarnessCooldowns[k])
		}
	}
	applyAll(t, &b, claim("t1", "r", "pi", "m", 0), throttle("t1", "r", k, thT0.Add(5*time.Hour), true, true),
		ev(0, "blocked_human", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r"}, ErrorCode: "HARNESS_THROTTLED"}))
	if tk := b.Tasks["t1"]; tk.Status != StatusBlockedHuman || tk.LastError != "HARNESS_THROTTLED" || b.HarnessCooldowns[k].AtCap != 5 || tk.Attempt != 1 {
		t.Fatalf("%+v %+v", tk, b.HarnessCooldowns[k])
	}
	applyAll(t, &b, ev(0, "unblocked", eventlog.RunData{TaskRef: task("t1")}))
	if tk := b.Tasks["t1"]; tk.Status != StatusQueued || tk.Attempt != 0 {
		t.Fatalf("after unblock: %+v", tk)
	}
}

func TestSubmittedResetsStreak(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	b.HarnessCooldowns = map[string]HarnessCooldown{
		"hermes/anthropic": {Until: thT0, Consecutive: 4, AtCap: 2, Reason: "rate limit"},
		"hermes/openai":    {Until: thT0, Consecutive: 3, AtCap: 1},
	}
	applyAll(t, &b, claim("t1", "r", "hermes", "anthropic/m", 0), ev(0, "submitted", eventlog.RunData{TaskRef: task("t1")}))
	a, o := b.HarnessCooldowns["hermes/anthropic"], b.HarnessCooldowns["hermes/openai"]
	if a.Consecutive != 0 || a.AtCap != 0 || !a.Until.Equal(thT0) || a.Reason != "rate limit" {
		t.Fatalf("anthropic = %+v", a)
	}
	if o.Consecutive != 3 || o.AtCap != 1 {
		t.Fatalf("an unrelated provider's streak was reset: %+v", o)
	}
	// A submit on a key with no cooldown entry creates none.
	b3 := boardWithTask(StatusQueued, 0)
	applyAll(t, &b3, claim("t1", "r", "pi", "m", 0), ev(0, "submitted", eventlog.RunData{TaskRef: task("t1")}))
	if len(b3.HarnessCooldowns) != 0 {
		t.Fatalf("submit created %v", b3.HarnessCooldowns)
	}
}

func TestCloneHarnessCooldownsIsolated(t *testing.T) {
	b := New()
	b.HarnessCooldowns = map[string]HarnessCooldown{"pi": {Until: thT0, Consecutive: 1}}
	c := b.Clone()
	c.HarnessCooldowns["pi"] = HarnessCooldown{Consecutive: 9}
	c.HarnessCooldowns["hermes"] = HarnessCooldown{}
	if cd := b.HarnessCooldowns["pi"]; cd.Consecutive != 1 || len(b.HarnessCooldowns) != 1 {
		t.Fatalf("clone aliases the original: %v", b.HarnessCooldowns)
	}
	if New().Clone().HarnessCooldowns != nil {
		t.Fatal("clone of an empty board grew a map")
	}
}

// Replaying the same events twice gives the same cooldowns: the reducer reads no clock.
func TestThrottleReplayDeterministic(t *testing.T) {
	evs := []eventlog.Event{
		claim("t1", "r", "hermes", "a/m", 0),
		throttle("t1", "r", "hermes/a", thT0.Add(time.Hour), true, false),
		requeueThrottled("t1", "r"),
	}
	run := func() Board {
		b := boardWithTask(StatusQueued, 0)
		applyAll(t, &b, evs...)
		return b
	}
	x, y := run(), run()
	if x.HarnessCooldowns["hermes/a"] != y.HarnessCooldowns["hermes/a"] {
		t.Fatal("replay differs")
	}
}

// WORKER_STALLED shares NoResultCount with NO_RESULT: a stall then a NO_RESULT (or the reverse)
// uses the one automatic retry.
func TestWorkerStalledCountsTowardNoResult(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	applyAll(t, &b, claim("t1", "r", "pi", "m", 0), ev(0, "requeued", eventlog.RunData{TaskRef: task("t1"), ErrorCode: "WORKER_STALLED"}))
	if tk := b.Tasks["t1"]; tk.Attempt != 1 || tk.NoResultCount != 1 || tk.LastError != "WORKER_STALLED" {
		t.Fatalf("%+v", tk)
	}
	applyAll(t, &b, claim("t1", "r2", "pi", "m", 0), ev(0, "blocked", eventlog.RunData{TaskRef: task("t1"), ErrorCode: "WORKER_STALLED"}))
	if tk := b.Tasks["t1"]; tk.Status != StatusBlocked || tk.NoResultCount != 2 {
		t.Fatalf("%+v", tk)
	}
}

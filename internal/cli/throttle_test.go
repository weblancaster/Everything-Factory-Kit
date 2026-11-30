package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/overview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// fakePi puts a fake `pi` first on PATH: --version prints a version, any other run prints body
// to stdout and exits code (it never writes result.json).
func fakePi(t *testing.T, body string, code int) {
	t.Helper()
	bin := t.TempDir()
	script := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'pi 1.5.2'; exit 0; fi\ncat <<'EOF_LOG'\n" + body + "\nEOF_LOG\nexit " + string(rune('0'+code)) + "\n"
	if err := os.WriteFile(filepath.Join(bin, "pi"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// fixedClock makes settleRun's throttle clock a variable the test moves.
func fixedClock(t *testing.T, at time.Time) *time.Time {
	t.Helper()
	now := at
	old := settleNow
	settleNow = func() time.Time { return now }
	t.Cleanup(func() { settleNow = old })
	return &now
}

func boardNow(t *testing.T) board.Board {
	t.Helper()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(context.Background()) }()
	b, err := s.Board(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func nextSettle(t *testing.T) map[string]any {
	t.Helper()
	c, out, e := run(t, nil, "next", "--role", "engineer", "--settle")
	if c != 0 {
		t.Fatalf("next: %d %s %s", c, out, e)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &m); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	return m
}

var thNow = time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)

// A throttled run is requeued without using an attempt or the NO_RESULT retry, and the cooldown of
// its harness/provider key is recorded with the log's retry-after.
func TestSettleThrottleRequeuesWithoutBurningRetries(t *testing.T) {
	versionSetup(t) // engineer: pi, model m/x -> key pi/m
	now := fixedClock(t, thNow)
	fakePi(t, "Error: HTTP 429 Too Many Requests\nRetry-After: 600", 1)
	queue(t, "t1")
	for i := 1; i <= 3; i++ {
		*now = thNow.Add(time.Duration(i) * 20 * time.Minute) // past the previous cooldown: each counts
		m := nextSettle(t)
		tk := boardNow(t).Tasks["t1"]
		if m["status"] != "queued" || tk.Status != board.StatusQueued || tk.Attempt != 0 || tk.NoResultCount != 0 || tk.LastError != "HARNESS_THROTTLED" {
			t.Fatalf("run %d: status %v task %+v", i, m["status"], tk)
		}
		cd := boardNow(t).HarnessCooldowns["pi/m"]
		if cd.Consecutive != i || !cd.Until.Equal(now.Add(10*time.Minute)) || cd.AtCap != 0 || cd.Reason == "" {
			t.Fatalf("run %d: cooldown %+v", i, cd)
		}
	}
}

// Workers that fail while the key is already cooling are requeued but do not extend or count.
func TestSettleThrottleBurstCountsOnce(t *testing.T) {
	versionSetup(t)
	fixedClock(t, thNow)
	fakePi(t, "HTTP 429 rate limit", 1)
	queue(t, "t1", "t2", "t3")
	for range 3 {
		nextSettle(t) // same instant: the 2nd and 3rd see the cooldown the 1st set
	}
	b := boardNow(t)
	cd := b.HarnessCooldowns["pi/m"]
	if cd.Consecutive != 1 || !cd.Until.Equal(thNow.Add(15*time.Minute)) {
		t.Fatalf("cooldown %+v", cd)
	}
	counted := 0
	s := store.Open(".factory", store.Options{})
	_ = s.Tail(context.Background(), 0, func(ev eventlog.Event) error {
		var d eventlog.ThrottleData
		if ev.Type == "harness_throttled" && json.Unmarshal(ev.Data, &d) == nil && d.Counted {
			counted++
		}
		return nil
	})
	_ = s.Close(context.Background())
	if counted != 1 {
		t.Fatalf("%d counted throttle events, want 1", counted)
	}
	for _, id := range []string{"t1", "t2", "t3"} {
		if tk := b.Tasks[id]; tk.Status != board.StatusQueued || tk.Attempt != 0 {
			t.Fatalf("%s = %+v", id, tk)
		}
	}
}

// 15m, 30m, 1h, 2h, 4h, then 5h from the 6th throttle; the 5th throttle at the cap (the 10th
// counted one) parks the task, the 9th does not.
func TestSettleThrottleBackoffAndParkAtCap(t *testing.T) {
	versionSetup(t)
	now := fixedClock(t, thNow)
	fakePi(t, "HTTP 429 rate limit", 1)
	queue(t, "t1")
	want := []time.Duration{15 * time.Minute, 30 * time.Minute, time.Hour, 2 * time.Hour, 4 * time.Hour, 5 * time.Hour, 5 * time.Hour, 5 * time.Hour, 5 * time.Hour}
	for i, w := range want {
		*now = now.Add(6 * time.Hour)
		if m := nextSettle(t); m["status"] != "queued" {
			t.Fatalf("throttle %d: %v", i+1, m)
		}
		cd := boardNow(t).HarnessCooldowns["pi/m"]
		if !cd.Until.Equal(now.Add(w)) || cd.Consecutive != i+1 {
			t.Fatalf("throttle %d: %+v, want wait %v", i+1, cd, w)
		}
		wantCap := 0
		if i >= 5 {
			wantCap = i - 4
		}
		if cd.AtCap != wantCap {
			t.Fatalf("throttle %d: AtCap %d, want %d", i+1, cd.AtCap, wantCap)
		}
	}
	*now = now.Add(6 * time.Hour)
	if m := nextSettle(t); m["status"] != "blocked_human" {
		t.Fatalf("10th throttle: %v", m)
	}
	tk := boardNow(t).Tasks["t1"]
	if tk.Status != board.StatusBlockedHuman || tk.LastError != "HARNESS_THROTTLED" || tk.Attempt != 1 || !strings.Contains(tk.LastMessage, "efk unblock t1") {
		t.Fatalf("%+v", tk)
	}
}

// A run that exits 0, or whose rate-limit text is not in the last 20 lines, is not a throttle.
func TestSettleNoThrottleWithoutSignatureOrWithExitZero(t *testing.T) {
	versionSetup(t)
	fixedClock(t, thNow)
	queue(t, "t1")
	fakePi(t, "HTTP 429 rate limit", 0)
	nextSettle(t)
	if tk := boardNow(t).Tasks["t1"]; tk.LastError != "NO_RESULT" || tk.Attempt != 1 || tk.NoResultCount != 1 {
		t.Fatalf("exit 0: %+v", tk)
	}
	if len(boardNow(t).HarnessCooldowns) != 0 {
		t.Fatal("exit 0 set a cooldown")
	}
	body := "HTTP 429 rate limit\n" + strings.Repeat("working\n", 20)
	fakePi(t, body, 1)
	nextSettle(t)
	if tk := boardNow(t).Tasks["t1"]; tk.LastError != "NO_RESULT" || tk.Status != board.StatusBlocked {
		t.Fatalf("old signature: %+v", tk)
	}
	if len(boardNow(t).HarnessCooldowns) != 0 {
		t.Fatal("a signature outside the last 20 lines set a cooldown")
	}
}

// A run that wrote result.json is never a throttle, whatever its log says.
func TestSettleNoThrottleWhenResultWritten(t *testing.T) {
	versionSetup(t)
	fixedClock(t, thNow)
	bin := t.TempDir()
	script := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo pi 1; exit 0; fi\necho 'HTTP 429 rate limit'\necho '{\"summary\":\"done\"}' > \"$EFK_RESULT_PATH\"\nexit 1\n"
	_ = os.WriteFile(filepath.Join(bin, "pi"), []byte(script), 0o755)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	queue(t, "t1")
	nextSettle(t)
	if len(boardNow(t).HarnessCooldowns) != 0 {
		t.Fatal("a run with a result set a cooldown")
	}
	if tk := boardNow(t).Tasks["t1"]; tk.LastError == "HARNESS_THROTTLED" {
		t.Fatalf("%+v", tk)
	}
}

// The retry capsule never quotes a throttled run as the previous attempt.
func TestPriorAttemptSkipsThrottledRun(t *testing.T) {
	versionSetup(t)
	fixedClock(t, thNow)
	fakePi(t, "HTTP 429 rate limit", 1)
	queue(t, "t1")
	nextSettle(t) // run 1: throttled, worker.log holds the 429 text
	var first string
	if tk := boardNow(t).Tasks["t1"]; tk.RunID == "" {
		t.Fatal("no run")
	} else {
		first = tk.RunID
	}
	if _, err := os.Stat(filepath.Join(".factory", "runs", first, "worker.log")); err != nil {
		t.Fatal(err)
	}
	e := &cfgEnv{dir: ".factory", reg: effect.NewRegistry()}
	tk := boardNow(t).Tasks["t1"]
	cp := *tk
	cp.Attempt = 1
	if pa := e.priorAttempt(context.Background(), &cp, "r-next"); pa != nil {
		t.Fatalf("a throttled run was quoted: %+v", pa)
	}
}

func cdDaemon(t *testing.T, d *daemon, buf *bytes.Buffer) {
	t.Helper()
	d.out, d.waiting = buf, map[string]bool{}
}

// cooling pauses only the throttled harness/provider key, logs one waiting line per window, and
// resumes once now reaches Until.
func TestDaemonCoolingScopesToProviderAndResumes(t *testing.T) {
	until := thNow.Add(30 * time.Minute)
	b := board.New()
	b.HarnessCooldowns = map[string]board.HarnessCooldown{"hermes/anthropic": {Until: until, Consecutive: 2, Reason: "rate limit"}}
	now := thNow
	var buf bytes.Buffer
	d := &daemon{now: func() time.Time { return now }}
	cdDaemon(t, d, &buf)
	anth := config.Role{Harness: "hermes", Model: "anthropic/claude-x"}
	openai := config.Role{Harness: "hermes", Model: "openai/gpt-5"}
	if !d.cooling(b, anth) || !d.cooling(b, anth) {
		t.Fatal("the throttled provider is not cooling")
	}
	if d.cooling(b, openai) || d.cooling(b, config.Role{Harness: "pi", Model: "anthropic/m"}) || d.cooling(b, config.Role{Command: "true"}) {
		t.Fatal("an unrelated key is cooling")
	}
	if n := strings.Count(buf.String(), `"step":"waiting"`); n != 1 || !strings.Contains(buf.String(), "cooldown:hermes/anthropic") {
		t.Fatalf("want one waiting line, got %d: %s", n, buf.String())
	}
	now = until.Add(-time.Second)
	if !d.cooling(b, anth) {
		t.Fatal("resumed early")
	}
	now = until // now == Until: the window is over
	if d.cooling(b, anth) {
		t.Fatal("still cooling at Until")
	}
	// A new window logs again.
	b.HarnessCooldowns["hermes/anthropic"] = board.HarnessCooldown{Until: until.Add(time.Hour)}
	buf.Reset()
	if !d.cooling(b, anth) || strings.Count(buf.String(), `"step":"waiting"`) != 1 {
		t.Fatalf("second window: %s", buf.String())
	}
}

// Tick level: a queued task of a cooling provider is not claimed, the other provider's is, and the
// paused one runs after Until.
func TestDaemonTickPausesThrottledProviderOnly(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
	writeCfg(t, "roles:\n  ra: {harness: hermes, model: anthropic/m, env_allow: [PATH, HOME]}\n  rb: {harness: hermes, model: openai/m, env_allow: [PATH, HOME]}\ngates:\n  commands:\n    test: \"true\"\n")
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	remote := t.TempDir()
	gitT(t, "init", "-q", "--bare", remote)
	gitT(t, "remote", "add", "origin", remote)
	queueRole(t, "ra", "p.a")
	queueRole(t, "rb", "p.b")
	s := store.Open(".factory", store.Options{})
	err := s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("harness_throttled", eventlog.ThrottleData{Key: "hermes/anthropic", Harness: "hermes", Until: thNow.Add(time.Hour), Reason: "rate limit", Counted: true})
		return err
	})
	_ = s.Close(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	now := thNow
	var buf bytes.Buffer
	var ran []string
	reg := effect.NewRegistry()
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &buf, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}, now: func() time.Time { return now },
		worker: func(tk *board.Task, ws string) (map[string]any, error) {
			ran = append(ran, tk.TaskID)
			return map[string]any{}, nil
		}}
	waitRuns(t, d)
	tickWait(t, d)
	if strings.Join(ran, ",") != "p.b" {
		t.Fatalf("ran %v, want only p.b", ran)
	}
	if n := strings.Count(buf.String(), "cooldown:hermes/anthropic"); n != 1 {
		t.Fatalf("%d waiting lines: %s", n, buf.String())
	}
	tickWait(t, d)
	if strings.Contains(strings.Join(ran, ","), "p.a") || strings.Count(buf.String(), "cooldown:hermes/anthropic") != 1 {
		t.Fatalf("second tick inside the window: ran %v, log %s", ran, buf.String())
	}
	now = thNow.Add(time.Hour)
	tickWait(t, d)
	if !strings.Contains(strings.Join(ran, ","), "p.a") {
		t.Fatalf("p.a did not resume after Until: %v", ran)
	}
}

func TestOverviewAndDiagnosticsShowActiveCooldowns(t *testing.T) {
	b := board.New()
	b.HarnessCooldowns = map[string]board.HarnessCooldown{
		"hermes/openai":    {Until: thNow.Add(time.Hour), Consecutive: 2, AtCap: 0, Reason: "usage limit"},
		"hermes/anthropic": {Until: thNow.Add(time.Minute), Consecutive: 1, Reason: "rate limit"},
		"pi":               {Until: thNow, Consecutive: 3}, // over: not shown
	}
	got := overview.ActiveCooldowns(b, thNow)
	if len(got) != 2 || got[0].Key != "hermes/anthropic" || got[1].Key != "hermes/openai" || got[1].Until != "2026-11-30T13:00:00Z" || got[1].Consecutive != 2 {
		t.Fatalf("%+v", got)
	}
	ov := overview.Build(overview.Input{Board: b, Now: thNow})
	raw, _ := json.Marshal(ov)
	if !strings.Contains(string(raw), `"cooldowns":[{"key":"hermes/anthropic"`) {
		t.Fatalf("overview json has no cooldowns: %s", raw)
	}
	if raw, _ := json.Marshal(overview.Build(overview.Input{Board: board.New(), Now: thNow})); strings.Contains(string(raw), "cooldowns") {
		t.Fatal("cooldowns not omitted when none")
	}
	d := cooldownDetail(b.HarnessCooldowns, thNow)
	if d != "rate limited: hermes/anthropic until 2026-11-30T12:01:00Z (throttle 1, rate limit); hermes/openai until 2026-11-30T13:00:00Z (throttle 2, usage limit)" {
		t.Fatalf("detail = %q", d)
	}
	if cooldownDetail(nil, thNow) != "" || cooldownDetail(map[string]board.HarnessCooldown{"pi": {Until: thNow}}, thNow) != "" {
		t.Fatal("an expired cooldown is shown")
	}
}

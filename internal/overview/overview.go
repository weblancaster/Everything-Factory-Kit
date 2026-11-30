// Package overview classifies a board into the pipeline stages the desktop app renders.
// Build is pure: the caller (internal/cli) reads the board, the event log, titles, PR numbers,
// pending items and daemon status once and passes them in. This package never imports cli and
// never touches the filesystem, so the stage model lives in exactly one place.
package overview

import (
	"encoding/json"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/cost"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

const (
	WindowDays = 7
	MaxItems   = 500
	MaxRecent  = 50
	TitleRunes = 120

	stagePlanReview = "PLAN_REVIEW"
	stagePlan       = "PLAN"
)

// Pending is one `efk pending` entry (self-approved effects already excluded by the caller).
type Pending struct {
	ID       string // plan:<id>, effect:<id>, improve:<id>, config, killswitch, task:<id>
	What     string
	Blockers int // review blocker_count (plan-blocked only)
	// ErrorCode, TaskID and LogLine describe a stuck review (review-stuck:<plan> only).
	ErrorCode, TaskID, LogLine string
}

// Daemon is the installed state of the daemon service for the factory's repo.
type Daemon struct {
	Installed bool   `json:"installed"`
	Label     string `json:"label"`
	// Running is whether a daemon holds locks/daemon.lock; null when it cannot be determined.
	Running *bool `json:"running"`
	// Resources is the daemon's last resource sample; omitted where no sampler exists (Windows).
	Resources *Resources `json:"resources,omitempty"`
}

// Input is everything Build needs. Title and PR are lazy so only displayed items pay for a blob read.
type Input struct {
	Board  board.Board
	Events []eventlog.Event
	Title  func(taskID string) string // raw task text ("" = unknown)
	// PlanTitle is the stored plan's `# Title` ("" = none or unknown); nil = all "".
	PlanTitle func(planID string) string
	PR        func(taskID string) *int // nil = none
	Pending   []Pending
	Daemon    Daemon
	Now       time.Time
}

type Item struct {
	ID     string  `json:"id"`
	Kind   string  `json:"kind"`
	Title  string  `json:"title"`
	Status string  `json:"status"`
	Since  *string `json:"since"`
	// PlanID is the plan the item belongs to (tasks, and effects via their task); omitted when none.
	PlanID string `json:"plan_id,omitempty"`
	// Blockers is the review blocker count (plan-blocked items only).
	Blockers int `json:"blockers,omitempty"`
	// ErrorCode, TaskID and LogLine are set on a plan-stuck item: the blocked review task, its
	// error code and the first line of its worker.log. TaskID is also set on effect items
	// (the effect's task, when it has one).
	ErrorCode string `json:"error_code,omitempty"`
	TaskID    string `json:"task_id,omitempty"`
	LogLine   string `json:"log_line,omitempty"`
	// Stage is the stage an off-path task was in (needs_you, retrying, blocked task items only).
	Stage string `json:"stage,omitempty"`
	// Question is the worker's question on a needs_you task waiting for `efk reply` (ErrorCode
	// WORKER_QUESTION); untrusted worker text, shown as plain text.
	Question string `json:"question,omitempty"`
	// Evidence is the release checklist (passed-stage tasks only; null elsewhere).
	Evidence *Evidence `json:"evidence"`
}

// Evidence is read from the merge check stored on the task's latest verified_pass; overview
// never runs git. MergesClean/Base/CheckedAt are null when the check did not run or failed.
type Evidence struct {
	GatesPassed bool     `json:"gates_passed"`
	MergesClean *bool    `json:"merges_clean"`
	Overlaps    []string `json:"overlaps"`
	Base        *string  `json:"base"`
	HeadSHA     string   `json:"head_sha"`
	CheckedAt   *string  `json:"checked_at"`
}

// evidence builds t's checklist; overlaps are the other passed tasks whose changed files intersect t's.
func evidence(b board.Board, id string, t *board.Task) *Evidence {
	ev := &Evidence{GatesPassed: true, HeadSHA: t.VerifiedSHA, Overlaps: []string{}}
	m := t.Merge
	if m == nil {
		return ev
	}
	if m.Base != "" {
		ev.Base = &m.Base
	}
	if m.CheckedAt != "" {
		ev.CheckedAt = &m.CheckedAt
	}
	if m.Clean != nil {
		c := *m.Clean
		ev.MergesClean = &c
	}
	if len(m.ChangedFiles) == 0 {
		return ev
	}
	mine := map[string]bool{}
	for _, f := range m.ChangedFiles {
		mine[f] = true
	}
	for oid, o := range b.Tasks {
		if oid == id || o.Status != board.StatusVerifiedPass || o.Merge == nil || isPlanner(o) {
			continue
		}
		for _, f := range o.Merge.ChangedFiles {
			if mine[f] {
				ev.Overlaps = append(ev.Overlaps, oid)
				break
			}
		}
	}
	sort.Strings(ev.Overlaps)
	return ev
}

type Bucket struct {
	ID        string `json:"id"`
	Count     int    `json:"count"`
	TaskCount int    `json:"task_count"`
	Items     []Item `json:"items"`
}

type Series struct {
	InFlight   []int      `json:"in_flight"`
	Released   []int      `json:"released"`
	PassRate   []*float64 `json:"pass_rate"`
	Throughput []float64  `json:"throughput"`
}

type Deltas struct {
	InFlight   int      `json:"in_flight"`
	Released   int      `json:"released"`
	PassRate   *float64 `json:"pass_rate"`
	Throughput float64  `json:"throughput"`
}

type Metrics struct {
	InFlight          int      `json:"in_flight"`
	ReleasedWindow    int      `json:"released_window"`
	ReleasedTotal     int      `json:"released_total"`
	PassRate          *float64 `json:"pass_rate"`
	ThroughputPerHour float64  `json:"throughput_per_hour"`
	OldestQueuedS     *int64   `json:"oldest_queued_s"`
	Series            Series   `json:"series"`
	Deltas            Deltas   `json:"deltas"`
	SeriesDays        []string `json:"series_days"`
}

type Recent struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"`
	PlanID string `json:"plan_id"`
	At     string `json:"at"`
	PR     *int   `json:"pr"`
}

// Older counts tasks that left the 7-day window; they keep the conservation invariant checkable.
type Older struct {
	Released  int
	Cancelled int
}

// Autonomy lists approved plans that release on their own (Board.Plans[id].Autonomous), sorted.
// Status must be approved: an imported plan_rejected after an autonomous approve keeps the flag.
type Autonomy struct {
	Plans []string `json:"plans"`
}

type Overview struct {
	V           int        `json:"v"`
	GeneratedAt string     `json:"generated_at"`
	WindowDays  int        `json:"window_days"`
	Stages      []Bucket   `json:"stages"`
	OffPath     []Bucket   `json:"off_path"`
	Metrics     Metrics    `json:"metrics"`
	Recent      []Recent   `json:"recent"`
	Activity    []Activity `json:"activity"`
	Daemon      Daemon     `json:"daemon"`
	// Cooldowns lists the harness/provider rate-limit cooldowns still in force (now < until),
	// sorted by key; omitted when none. The daemon claims nothing for these keys until `until`.
	Cooldowns []Cooldown `json:"cooldowns,omitempty"`
	Autonomy  Autonomy   `json:"autonomy"`
	Cost      Cost       `json:"cost"`
	// Plans holds the plans referenced by a plan_id on any returned item or activity entry.
	Plans map[string]PlanRef `json:"plans,omitempty"`
	Older Older              `json:"-"`
}

// Cooldown is one active harness/provider rate-limit cooldown.
type Cooldown struct {
	Key         string `json:"key"`
	Until       string `json:"until"` // RFC 3339 UTC
	Consecutive int    `json:"consecutive"`
	AtCap       int    `json:"at_cap"`
	Reason      string `json:"reason,omitempty"`
}

// ActiveCooldowns returns the cooldowns of b still in force at now, sorted by key.
func ActiveCooldowns(b board.Board, now time.Time) []Cooldown {
	var out []Cooldown
	for k, cd := range b.HarnessCooldowns {
		if now.Before(cd.Until) {
			out = append(out, Cooldown{Key: k, Until: cd.Until.UTC().Format(time.RFC3339), Consecutive: cd.Consecutive, AtCap: cd.AtCap, Reason: cd.Reason})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

// PlanRef is the title ("" when the plan has no `# Title`) and board status of a referenced plan.
type PlanRef struct {
	Title  string `json:"title"`
	Status string `json:"status"`
}

// CostWindow is the estimated spend of the runs whose window event falls in one window. USD is
// null when no run in it is priced; PriceTables is then [].
type CostWindow struct {
	USD          *float64 `json:"usd"`
	PricedRuns   int      `json:"priced_runs"`
	UnpricedRuns int      `json:"unpriced_runs"`
	UsageRuns    int      `json:"usage_runs"`
	TotalRuns    int      `json:"total_runs"`
	PriceTables  []string `json:"price_tables"`
}

// Cost is the spend today (since local midnight) and over the last 7×24 h.
type Cost struct {
	Today CostWindow `json:"today"`
	Week  CostWindow `json:"week"`
}

func costWindow(runs []cost.Run, from time.Time) CostWindow {
	var in []cost.Run
	for _, r := range runs {
		if cost.InWindow(r, &from, nil) {
			in = append(in, r)
		}
	}
	t := cost.Sum(in)
	w := CostWindow{PricedRuns: t.PricedRuns(), UnpricedRuns: t.UnpricedRuns, UsageRuns: t.UsageRuns, TotalRuns: t.TotalRuns, PriceTables: cost.PriceTables(in)}
	if w.PricedRuns > 0 {
		w.USD = &t.CostUSD
	}
	return w
}

// revising: a `efk plan revise` planner task for planID (revise-<id>-r<n>[-<k>].plan) is live.
func revising(b board.Board, planID string) bool {
	pre := "revise-" + planID + "-r"
	for id, t := range b.Tasks {
		if t.Stage != stagePlan || !strings.HasPrefix(id, pre) || !strings.HasSuffix(id, ".plan") {
			continue
		}
		switch t.Status {
		case board.StatusQueued, board.StatusClaimed, board.StatusSubmitted, board.StatusVerifiedFail:
			return true
		}
	}
	return false
}

// mergeInFlight: taskID has a git.merge_pr effect that already owns its row: proposed (shown as
// an effect: row or about to auto-execute) or approved with Attempting (executing now). An
// approved effect that is not attempting (e.g. CHECKS_PENDING) does not count: nothing is in
// flight and the release row is the human's retry path.
func mergeInFlight(b board.Board, taskID string) bool {
	for _, ef := range b.Effects {
		if ef.Kind != "git.merge_pr" || ef.TaskID != taskID {
			continue
		}
		if ef.Status == board.EffectProposed || (ef.Status == board.EffectApproved && ef.Attempting) {
			return true
		}
	}
	return false
}

// reviewSuffix is the plan review task id suffix (<plan>.plan-review).
const reviewSuffix = "plan-review"

func isPlanner(t *board.Task) bool { return t.Stage == stagePlanReview || t.Stage == stagePlan }

func inFlightStatus(s string) bool {
	return s == board.StatusQueued || s == board.StatusClaimed || s == board.StatusSubmitted || s == board.StatusVerifiedPass
}

// pathStage maps an on-path task status to its stage; "" for any other status.
func pathStage(status string) string {
	switch status {
	case board.StatusQueued:
		return "queued"
	case board.StatusClaimed:
		return "building"
	case board.StatusSubmitted:
		return "verifying"
	case board.StatusVerifiedPass:
		return "passed"
	}
	return ""
}

// facts are the event-derived timestamps, gathered in one pass over the log.
type facts struct {
	changed      map[string]time.Time // task -> ts of the event that moved it into its current status
	lastStage    map[string]string    // task -> stage of the last on-path status it held
	planAdded    map[string]time.Time
	planReviewed map[string]time.Time
	planRejected map[string]time.Time
	effProposed  map[string]time.Time
	candProposed map[string]time.Time
	candEval     map[string]time.Time
	passes       []time.Time // build-task verified_pass
	fails        []time.Time // build-task verified_fail
	releases     []time.Time // build-task releases
	inFlight     [WindowDays]int
}

type ref struct {
	TaskID      string `json:"task_id"`
	PlanID      string `json:"plan_id"`
	EffectID    string `json:"effect_id"`
	CandidateID string `json:"candidate_id"`
}

var taskEvents = map[string]bool{
	"task_queued": true, "task_cancelled": true, "claimed": true, "submitted": true, "checkpoint_passed": true,
	"verified_pass": true, "verified_fail": true, "requeued": true, "blocked": true, "blocked_human": true,
	"unblocked": true, "claim_expired": true, "result_invalid": true,
}

// replay folds events (seq <= head) through the reducer on a private board and records, per
// event, which task moved status. ends are the 7 bucket ends; the in-flight count is sampled
// just before the first event after each end.
func replay(head uint64, events []eventlog.Event, ends [WindowDays]time.Time) facts {
	f := facts{
		changed: map[string]time.Time{}, lastStage: map[string]string{}, planAdded: map[string]time.Time{}, planReviewed: map[string]time.Time{},
		planRejected: map[string]time.Time{}, effProposed: map[string]time.Time{},
		candProposed: map[string]time.Time{}, candEval: map[string]time.Time{},
	}
	rb := board.New()
	inFlight, k := 0, 0
	stateOf := func(id string) (string, bool) {
		if t := rb.Tasks[id]; t != nil {
			return t.Status, !isPlanner(t)
		}
		return "", false
	}
	for _, e := range events {
		if e.Seq > head {
			break
		}
		for k < WindowDays && e.TS.After(ends[k]) {
			f.inFlight[k] = inFlight
			k++
		}
		var r ref
		switch {
		case taskEvents[e.Type], e.Type == "effect_executed", strings.HasPrefix(e.Type, "plan_"),
			e.Type == "effect_proposed", e.Type == "candidate_proposed", e.Type == "eval_recorded":
			if len(e.Data) > 0 {
				_ = json.Unmarshal(e.Data, &r)
			}
		}
		taskID := r.TaskID
		if e.Type == "effect_executed" && taskID == "" {
			if ef := rb.Effects[r.EffectID]; ef != nil {
				taskID = ef.TaskID
			}
		}
		before, _ := stateOf(taskID)
		if err := board.Apply(&rb, e); err != nil {
			continue
		}
		switch e.Type {
		case "plan_added":
			f.planAdded[r.PlanID] = e.TS
		case "plan_reviewed":
			f.planReviewed[r.PlanID] = e.TS
		case "plan_rejected":
			f.planRejected[r.PlanID] = e.TS
		case "effect_proposed":
			f.effProposed[r.EffectID] = e.TS
		case "candidate_proposed":
			f.candProposed[r.CandidateID] = e.TS
		case "eval_recorded":
			f.candEval[r.CandidateID] = e.TS
		}
		if taskID == "" {
			continue
		}
		after, build := stateOf(taskID)
		if build && (e.Type == "verified_pass" || e.Type == "verified_fail") {
			if e.Type == "verified_pass" {
				f.passes = append(f.passes, e.TS)
			} else {
				f.fails = append(f.fails, e.TS)
			}
		}
		if after == before {
			continue
		}
		f.changed[taskID] = e.TS
		if s := pathStage(after); s != "" {
			f.lastStage[taskID] = s
		}
		if !build {
			continue
		}
		if inFlightStatus(before) {
			inFlight--
		}
		if inFlightStatus(after) {
			inFlight++
		}
		if after == board.StatusReleased {
			f.releases = append(f.releases, e.TS)
		}
	}
	for ; k < WindowDays; k++ {
		f.inFlight[k] = inFlight
	}
	return f
}

type entry struct {
	it  Item
	at  time.Time
	has bool
}

type acc struct {
	id      string
	count   int
	tasks   int
	entries []entry
}

func (a *acc) add(it Item, at time.Time, has bool, isTask bool) {
	a.count++
	if isTask {
		a.tasks++
	}
	if has {
		s := at.UTC().Format(time.RFC3339)
		it.Since = &s
	}
	a.entries = append(a.entries, entry{it, at, has})
}

// bucket sorts newest-since first (null last, then id) and caps the display sample; the counts stay full.
func (a *acc) bucket(title func(string) string) Bucket {
	sort.Slice(a.entries, func(i, j int) bool {
		x, y := a.entries[i], a.entries[j]
		if x.has != y.has {
			return x.has
		}
		if x.has && !x.at.Equal(y.at) {
			return x.at.After(y.at)
		}
		return x.it.ID < y.it.ID
	})
	items := make([]Item, 0, min(len(a.entries), MaxItems))
	for _, e := range a.entries[:min(len(a.entries), MaxItems)] {
		if e.it.Kind == "task" || e.it.Kind == "release" {
			e.it.Title = title(strings.TrimPrefix(e.it.ID, "release:")) // only displayed items pay for a blob read
		}
		items = append(items, e.it)
	}
	return Bucket{ID: a.id, Count: a.count, TaskCount: a.tasks, Items: items}
}

func lookup(m map[string]time.Time, id string) (time.Time, bool) {
	t, ok := m[id]
	return t, ok
}

func round1(x float64) float64 { return math.Round(x*10) / 10 }

func rate(pass, fail int) *float64 {
	if pass+fail == 0 {
		return nil
	}
	r := round1(float64(pass) / float64(pass+fail) * 100)
	return &r
}

// trimTitle is the first line of raw, cut to TitleRunes runes; empty falls back to id.
func trimTitle(raw, id string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(raw), "\n")
	line = strings.TrimSpace(line)
	if line == "" {
		return id
	}
	if r := []rune(line); len(r) > TitleRunes {
		line = string(r[:TitleRunes])
	}
	return line
}

func pendingKind(id string) string {
	switch {
	case strings.HasPrefix(id, "plan:"):
		return "plan"
	case strings.HasPrefix(id, "plan-blocked:"):
		return "plan-blocked"
	case strings.HasPrefix(id, "review-stuck:"):
		return "plan-stuck"
	case strings.HasPrefix(id, "routine-precheck:"):
		return "routine-precheck"
	case strings.HasPrefix(id, "effect:"):
		return "effect"
	case strings.HasPrefix(id, "improve:"):
		return "improve"
	case id == "config":
		return "config"
	case id == "killswitch":
		return "killswitch"
	}
	return ""
}

// Build classifies in.Board into stages (see the stage model in the task contract).
func Build(in Input) Overview {
	now := in.Now
	_, off := now.Zone()
	loc := time.FixedZone("", off)
	y, m, d := now.In(loc).Date()
	midnight := time.Date(y, m, d, 0, 0, 0, 0, loc)
	var starts, ends [WindowDays]time.Time
	days := make([]string, WindowDays)
	for k := range WindowDays {
		starts[k] = midnight.AddDate(0, 0, k-(WindowDays-1))
		ends[k] = starts[k].AddDate(0, 0, 1)
		days[k] = starts[k].Format("2006-01-02")
	}
	ends[WindowDays-1] = now
	cutoff := now.AddDate(0, 0, -WindowDays)
	inWindow := func(t time.Time) bool { return !t.Before(cutoff) }

	b := in.Board
	f := replay(b.HeadSeq, in.Events, ends)
	planTitle := func(id string) string { // the plan's `# Title`, else id
		if in.PlanTitle != nil {
			if t := strings.TrimSpace(in.PlanTitle(id)); t != "" {
				return trimTitle(t, id)
			}
		}
		return id
	}
	title := func(id string) string {
		// A planning task (e.g. ask-<x>.plan) shows its plan's title (the request title), not
		// "Plan this request: …".
		if t := b.Tasks[id]; t != nil && t.Stage == stagePlan && t.PlanID != "" {
			if pt := planTitle(t.PlanID); pt != t.PlanID {
				return pt
			}
		}
		if in.Title == nil {
			return id
		}
		return trimTitle(in.Title(id), id)
	}

	names := []string{"planning", "queued", "building", "verifying", "passed", "released"}
	off_ := []string{"needs_you", "retrying", "blocked", "cancelled"}
	st := map[string]*acc{}
	for _, n := range append(append([]string{}, names...), off_...) {
		st[n] = &acc{id: n}
	}
	var ov Overview
	var oldestQueued *time.Time

	for id, p := range b.Plans {
		at, has := lookup(f.planAdded, id)
		switch p.Status {
		case "draft", "reviewed":
			status := p.Status
			if rt := b.Tasks[id+"."+reviewSuffix]; rt != nil && rt.Stage == stagePlanReview && rt.Status == board.StatusBlocked {
				status = "review_stuck"
			}
			st["planning"].add(Item{ID: id, Kind: "plan", Title: planTitle(id), Status: status}, at, has, false)
		case "rejected":
			if rt, ok := lookup(f.planRejected, id); ok && inWindow(rt) {
				st["cancelled"].add(Item{ID: id, Kind: "plan", Title: planTitle(id), Status: p.Status}, rt, true, false)
			}
		}
	}

	var released int
	for id, t := range b.Tasks {
		at, has := lookup(f.changed, id)
		it := Item{ID: id, Kind: "task", Status: t.Status, PlanID: t.PlanID}
		offPath := it // off-path buckets also carry the stage the task was in
		if isPlanner(t) {
			offPath.Stage = "planning"
		} else {
			offPath.Stage = f.lastStage[id]
		}
		if t.Status == board.StatusBlockedHuman {
			if t.LastError == board.QuestionCode {
				offPath.ErrorCode, offPath.Question = t.LastError, t.LastMessage
			}
			st["needs_you"].add(offPath, at, has, true)
			continue
		}
		if t.Stage == stagePlan && strings.HasPrefix(t.PlanID, "ask-") {
			// Initial planner task: visible until its draft plan replaces it (verified_pass).
			switch t.Status {
			case board.StatusQueued, board.StatusClaimed, board.StatusSubmitted, board.StatusVerifiedFail:
				st["planning"].add(it, at, has, true)
				continue
			case board.StatusBlocked:
				st["blocked"].add(offPath, at, has, true)
				continue
			}
		}
		if isPlanner(t) {
			continue
		}
		switch t.Status {
		case board.StatusQueued:
			st["queued"].add(it, at, has, true)
			if has && (oldestQueued == nil || at.Before(*oldestQueued)) {
				a := at
				oldestQueued = &a
			}
		case board.StatusClaimed:
			if t.ClaimedAtUnix > 0 {
				at, has = time.Unix(t.ClaimedAtUnix, 0), true
			}
			st["building"].add(it, at, has, true)
		case board.StatusSubmitted:
			st["verifying"].add(it, at, has, true)
		case board.StatusVerifiedPass:
			it.Evidence = evidence(b, id, t)
			st["passed"].add(it, at, has, true)
			if !mergeInFlight(b, id) {
				// Waiting on `efk release`: tell the human. Not a task row (task_count and the
				// in_flight metric, which read the passed stage, are unchanged).
				rel := Item{ID: "release:" + id, Kind: "release", Status: t.Status, PlanID: t.PlanID, Evidence: it.Evidence}
				st["needs_you"].add(rel, at, has, false)
			}
		case board.StatusReleased:
			released++
			if has && inWindow(at) {
				st["released"].add(it, at, has, true)
			} else {
				ov.Older.Released++
			}
		case board.StatusVerifiedFail:
			st["retrying"].add(offPath, at, has, true)
		case board.StatusBlocked:
			st["blocked"].add(offPath, at, has, true)
		case board.StatusCancelled:
			if has && inWindow(at) {
				st["cancelled"].add(it, at, has, true)
			} else {
				ov.Older.Cancelled++
			}
		}
	}

	for _, p := range in.Pending {
		kind := pendingKind(p.ID)
		if kind == "" {
			continue // task:<id> is taken from the board; unknown ids are not ours to show
		}
		it := Item{ID: p.ID, Kind: kind, Title: p.What, Status: "pending"}
		if kind == "plan-blocked" {
			it.Blockers = p.Blockers
		}
		var at time.Time
		var has bool
		switch kind {
		case "plan", "plan-blocked":
			pid := strings.TrimPrefix(strings.TrimPrefix(p.ID, "plan-blocked:"), "plan:")
			it.Title = planTitle(pid)
			if pl := b.Plans[pid]; pl != nil {
				it.Status = pl.Status
			}
			at, has = lookup(f.planReviewed, pid)
			if kind == "plan-blocked" && revising(b, pid) {
				// A revise planner task is live: nothing for the human to do until the
				// review runs again, so the plan sits in Planning, not Needs you.
				st["planning"].add(Item{ID: pid, Kind: "plan", Title: planTitle(pid), Status: "revising"}, at, has, false)
				continue
			}
		case "plan-stuck":
			pid := strings.TrimPrefix(p.ID, "review-stuck:")
			it.Title, it.Status, it.ErrorCode, it.TaskID, it.LogLine, it.PlanID = planTitle(pid), p.ErrorCode, p.ErrorCode, p.TaskID, p.LogLine, pid
			if it.Status == "" {
				it.Status = "review_stuck"
			}
			if t := b.Tasks[p.TaskID]; t != nil {
				at, has = lookup(f.changed, p.TaskID)
			}
		case "improve":
			cid := strings.TrimPrefix(p.ID, "improve:")
			if at, has = lookup(f.candEval, cid); !has {
				at, has = lookup(f.candProposed, cid)
			}
		case "effect":
			eid := strings.TrimPrefix(p.ID, "effect:")
			at, has = lookup(f.effProposed, eid)
			if ef := b.Effects[eid]; ef != nil {
				it.TaskID = ef.TaskID
				if t := b.Tasks[ef.TaskID]; t != nil {
					it.PlanID = t.PlanID
				}
			}
		}
		st["needs_you"].add(it, at, has, false)
	}

	ov.V, ov.WindowDays = 1, WindowDays
	ov.GeneratedAt = now.UTC().Format(time.RFC3339)
	ov.Daemon = in.Daemon
	ov.Cooldowns = ActiveCooldowns(in.Board, now)
	ov.Stages, ov.OffPath = []Bucket{}, []Bucket{}
	for _, n := range names {
		ov.Stages = append(ov.Stages, st[n].bucket(title))
	}
	for _, n := range off_ {
		ov.OffPath = append(ov.OffPath, st[n].bucket(title))
	}
	ov.Metrics = metrics(f, st, released, oldestQueued, now, starts, ends, days)
	ov.Recent = recent(b, f, in.PR, title)
	ov.Activity = activity(b, in.Events, title)
	ov.Plans = planRefs(b, ov, in.PlanTitle)
	runs := cost.Collect(b, in.Events, b.HeadSeq)
	ov.Cost = Cost{Today: costWindow(runs, midnight), Week: costWindow(runs, now.Add(-7*24*time.Hour))}
	ov.Autonomy.Plans = []string{}
	for id, pl := range b.Plans {
		if pl != nil && pl.Autonomous && pl.Status == "approved" {
			ov.Autonomy.Plans = append(ov.Autonomy.Plans, id)
		}
	}
	sort.Strings(ov.Autonomy.Plans)
	return ov
}

// planRefs collects every plan_id on a returned item or activity entry; nil when there is none.
func planRefs(b board.Board, ov Overview, planTitle func(string) string) map[string]PlanRef {
	var out map[string]PlanRef
	add := func(id string) {
		if id == "" {
			return
		}
		if _, ok := out[id]; ok {
			return
		}
		if out == nil {
			out = map[string]PlanRef{}
		}
		r := PlanRef{}
		if pl := b.Plans[id]; pl != nil {
			r.Status = pl.Status
		}
		if planTitle != nil {
			r.Title = planTitle(id)
		}
		out[id] = r
	}
	for _, bk := range append(append([]Bucket{}, ov.Stages...), ov.OffPath...) {
		for _, it := range bk.Items {
			add(it.PlanID)
		}
	}
	for _, a := range ov.Activity {
		add(a.PlanID)
	}
	for _, r := range ov.Recent {
		add(r.PlanID)
	}
	return out
}

func metrics(f facts, st map[string]*acc, released int, oldestQueued *time.Time, now time.Time, starts, ends [WindowDays]time.Time, days []string) Metrics {
	cutoff := now.AddDate(0, 0, -WindowDays)
	inRange := func(t time.Time) bool { return !t.Before(cutoff) && !t.After(now) }
	count := func(ts []time.Time, from, to time.Time, fromIncl bool) int { // (from,to] or [from,to]
		n := 0
		for _, t := range ts {
			if t.After(to) || t.Before(from) || (!fromIncl && t.Equal(from)) {
				continue
			}
			n++
		}
		return n
	}
	var wp, wf int
	for _, t := range f.passes {
		if inRange(t) {
			wp++
		}
	}
	for _, t := range f.fails {
		if inRange(t) {
			wf++
		}
	}
	m := Metrics{
		InFlight:       st["queued"].tasks + st["building"].tasks + st["verifying"].tasks + st["passed"].tasks,
		ReleasedWindow: st["released"].tasks,
		ReleasedTotal:  released,
		PassRate:       rate(wp, wf),
		SeriesDays:     days,
		Series: Series{InFlight: make([]int, WindowDays), Released: make([]int, WindowDays),
			PassRate: make([]*float64, WindowDays), Throughput: make([]float64, WindowDays)},
	}
	m.ThroughputPerHour = round1(float64(count(f.releases, now.Add(-24*time.Hour), now, false)) / 24)
	if oldestQueued != nil {
		s := max(int64(now.Sub(*oldestQueued).Seconds()), 0)
		m.OldestQueuedS = &s
	}
	for k := range WindowDays {
		last := k == WindowDays-1
		inBucket := func(t time.Time) bool {
			return !t.Before(starts[k]) && (t.Before(ends[k]) || (last && t.Equal(ends[k])))
		}
		var p, fl, rel int
		for _, t := range f.passes {
			if inBucket(t) {
				p++
			}
		}
		for _, t := range f.fails {
			if inBucket(t) {
				fl++
			}
		}
		for _, t := range f.releases {
			if inBucket(t) {
				rel++
			}
		}
		m.Series.InFlight[k] = f.inFlight[k]
		m.Series.Released[k] = rel
		m.Series.PassRate[k] = rate(p, fl)
		m.Series.Throughput[k] = round1(float64(count(f.releases, ends[k].Add(-24*time.Hour), ends[k], false)) / 24)
	}
	s := m.Series
	m.Deltas = Deltas{InFlight: s.InFlight[WindowDays-1] - s.InFlight[0], Released: s.Released[WindowDays-1] - s.Released[0],
		Throughput: round1(s.Throughput[WindowDays-1] - s.Throughput[0])}
	if a, z := s.PassRate[0], s.PassRate[WindowDays-1]; a != nil && z != nil {
		d := round1(*z - *a)
		m.Deltas.PassRate = &d
	}
	return m
}

func recent(b board.Board, f facts, pr func(string) *int, title func(string) string) []Recent {
	type row struct {
		id string
		at time.Time
	}
	var rows []row
	for id, t := range b.Tasks {
		if at, ok := f.changed[id]; ok && !isPlanner(t) {
			rows = append(rows, row{id, at})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if !rows[i].at.Equal(rows[j].at) {
			return rows[i].at.After(rows[j].at)
		}
		return rows[i].id < rows[j].id
	})
	out := []Recent{}
	for _, r := range rows[:min(len(rows), MaxRecent)] {
		t := b.Tasks[r.id]
		rc := Recent{ID: r.id, Title: title(r.id), Status: t.Status, PlanID: t.PlanID, At: r.at.UTC().Format(time.RFC3339)}
		if pr != nil {
			rc.PR = pr(r.id)
		}
		out = append(out, rc)
	}
	return out
}

package board

import (
	"encoding/json"
	"errors"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func ev(seq uint64, typ string, data any) eventlog.Event {
	var raw json.RawMessage
	if data != nil {
		raw, _ = json.Marshal(data)
	}
	return eventlog.Event{V: 3, Seq: seq, Type: typ, Data: raw, Hash: "h" + typ, OpID: "op" + typ, Actor: eventlog.Actor{Kind: "human", ID: "u"}}
}

// boardWithTask returns a board holding t1 in status with attempt.
func boardWithTask(status string, attempt int) Board {
	b := New()
	b.Tasks["t1"] = &Task{TaskID: "t1", PlanID: "p1", Status: status, Attempt: attempt}
	return b
}

func boardWithEffect(status string, needsYes bool) Board {
	b := New()
	b.Effects["e1"] = &Effect{EffectID: "e1", Kind: "k", Status: status, NeedsYes: needsYes}
	return b
}

func task(id string) eventlog.TaskRef { return eventlog.TaskRef{TaskID: id} }

func TestTaskTransitions(t *testing.T) {
	rows := []struct {
		name    string
		from    string
		attempt int
		typ     string
		data    any
		want    string
		wantErr bool
	}{
		{"queue new", "", 0, "task_queued", eventlog.TaskRef{TaskID: "t1", PlanID: "p1", Role: "engineer"}, StatusQueued, false},
		{"queue duplicate", StatusQueued, 0, "task_queued", task("t1"), "", true},
		{"requeue blocked_human", StatusBlockedHuman, 2, "task_queued", task("t1"), StatusQueued, false},
		{"claim", StatusQueued, 0, "claimed", task("t1"), StatusClaimed, false},
		{"claim twice", StatusClaimed, 1, "claimed", task("t1"), "", true},
		{"submit", StatusClaimed, 1, "submitted", task("t1"), StatusSubmitted, false},
		{"submit unclaimed", StatusQueued, 0, "submitted", task("t1"), "", true},
		{"checkpoint", StatusSubmitted, 1, "checkpoint_passed", task("t1"), StatusSubmitted, false},
		{"pass", StatusSubmitted, 1, "verified_pass", task("t1"), StatusVerifiedPass, false},
		{"pass unsubmitted", StatusClaimed, 1, "verified_pass", task("t1"), "", true},
		{"fail below default max", StatusSubmitted, 1, "verified_fail", task("t1"), StatusVerifiedFail, false},
		{"fail at default max 2", StatusSubmitted, 2, "verified_fail", task("t1"), StatusBlockedHuman, false},
		{"fail max_attempts 3 at 2", StatusSubmitted, 2, "verified_fail", eventlog.RunData{TaskRef: task("t1"), MaxAttempts: 3}, StatusVerifiedFail, false},
		{"fail max_attempts 3 at 3", StatusSubmitted, 3, "verified_fail", eventlog.RunData{TaskRef: task("t1"), MaxAttempts: 3}, StatusBlockedHuman, false},
		{"fail unsubmitted", StatusQueued, 0, "verified_fail", task("t1"), "", true},
		{"requeue after fail", StatusVerifiedFail, 1, "requeued", task("t1"), StatusQueued, false},
		{"requeue passed", StatusVerifiedPass, 1, "requeued", task("t1"), "", true},
		{"release via effect", StatusVerifiedPass, 1, "effect_executed", eventlog.EffectData{TaskRef: task("t1"), EffectID: "e1"}, StatusReleased, false},
		{"block", StatusClaimed, 1, "blocked", task("t1"), StatusBlocked, false},
		{"block_human", StatusVerifiedFail, 1, "blocked_human", task("t1"), StatusBlockedHuman, false},
		{"unblock", StatusBlocked, 1, "unblocked", task("t1"), StatusQueued, false},
		{"unblock not blocked", StatusQueued, 0, "unblocked", task("t1"), "", true},
		{"claim expired", StatusClaimed, 1, "claim_expired", task("t1"), StatusQueued, false},
		{"claim expired not claimed", StatusQueued, 0, "claim_expired", task("t1"), "", true},
		{"result invalid", StatusClaimed, 1, "result_invalid", task("t1"), StatusQueued, false},
		{"cancel", StatusQueued, 0, "task_cancelled", task("t1"), StatusCancelled, false},
		{"cancel released", StatusReleased, 1, "task_cancelled", task("t1"), "", true},
		{"claim cancelled", StatusCancelled, 0, "claimed", task("t1"), "", true},
		{"unknown task", "", 0, "claimed", task("t1"), "", true},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			b := New()
			if r.from != "" {
				b = boardWithTask(r.from, r.attempt)
			}
			if r.typ == "effect_executed" {
				b.Effects["e1"] = &Effect{EffectID: "e1", Status: EffectApproved}
			}
			got, err := Reduce(b, ev(10, r.typ, r.data))
			if r.wantErr {
				if err == nil {
					t.Fatalf("want error, got %s", got.Tasks["t1"].Status)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if s := got.Tasks["t1"].Status; s != r.want {
				t.Fatalf("status %s want %s", s, r.want)
			}
		})
	}
}

func TestClaimIncrementsAttempt(t *testing.T) {
	got, err := Reduce(boardWithTask(StatusQueued, 1), ev(2, "claimed", task("t1")))
	if err != nil || got.Tasks["t1"].Attempt != 2 {
		t.Fatalf("%v %+v", err, got.Tasks["t1"])
	}
}

func TestEffectTransitions(t *testing.T) {
	ed := func(extra ...func(*eventlog.EffectData)) eventlog.EffectData {
		d := eventlog.EffectData{EffectID: "e1", Kind: "k"}
		for _, f := range extra {
			f(&d)
		}
		return d
	}
	rows := []struct {
		name     string
		from     string
		needsYes bool
		typ      string
		data     any
		want     string
		wantErr  bool
	}{
		{"propose", "", false, "effect_proposed", ed(), EffectProposed, false},
		{"propose duplicate", EffectProposed, false, "effect_proposed", ed(), "", true},
		{"deny proposed", EffectProposed, true, "effect_denied", ed(), EffectDenied, false},
		{"deny approved", EffectApproved, true, "effect_denied", ed(), EffectDenied, false},
		{"approve", EffectProposed, true, "effect_approved", ed(), EffectApproved, false},
		{"approve attempting", EffectApproved, true, "effect_approved", ed(func(d *eventlog.EffectData) { d.Attempting = true }), EffectApproved, false},
		{"approve denied", EffectDenied, true, "effect_approved", ed(), "", true},
		{"execute approved", EffectApproved, true, "effect_executed", ed(), EffectExecuted, false},
		{"execute proposed no yes", EffectProposed, false, "effect_executed", ed(), EffectExecuted, false},
		{"execute proposed needs yes", EffectProposed, true, "effect_executed", ed(), "", true},
		{"execute denied", EffectDenied, false, "effect_executed", ed(), "", true},
		{"execute twice", EffectExecuted, false, "effect_executed", ed(), "", true},
		{"fail approved", EffectApproved, true, "effect_failed", ed(), EffectFailed, false},
		{"fail denied", EffectDenied, true, "effect_failed", ed(), "", true},
		{"unknown effect", "", false, "effect_approved", ed(), "", true},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			b := New()
			if r.from != "" {
				b = boardWithEffect(r.from, r.needsYes)
			}
			got, err := Reduce(b, ev(10, r.typ, r.data))
			if r.wantErr {
				if err == nil {
					t.Fatalf("want error, got %s", got.Effects["e1"].Status)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if s := got.Effects["e1"].Status; s != r.want {
				t.Fatalf("status %s want %s", s, r.want)
			}
		})
	}
}

func TestAttemptingFlag(t *testing.T) {
	d := eventlog.EffectData{EffectID: "e1", Attempting: true}
	got, err := Reduce(boardWithEffect(EffectApproved, true), ev(3, "effect_approved", d))
	if err != nil || !got.Effects["e1"].Attempting {
		t.Fatalf("%v %+v", err, got.Effects["e1"])
	}
	got, err = Reduce(got, ev(4, "effect_executed", eventlog.EffectData{EffectID: "e1"}))
	if err != nil || got.Effects["e1"].Attempting {
		t.Fatalf("%v %+v", err, got.Effects["e1"])
	}
}

func TestKillswitch(t *testing.T) {
	b, err := Reduce(New(), ev(1, "killswitch_engaged", eventlog.KillswitchData{Reason: "x"}))
	if err != nil || !b.Killswitch {
		t.Fatal("not engaged")
	}
	b, err = Reduce(b, ev(2, "killswitch_released", nil))
	if err != nil || b.Killswitch {
		t.Fatal("not released")
	}
}

func TestHeadAndVersion(t *testing.T) {
	b, err := Reduce(New(), ev(5, "task_queued", task("t1")))
	if err != nil || b.HeadSeq != 5 || b.StateVersion != 5 || b.HeadHash != "htask_queued" || b.OpIDs["optask_queued"] != 5 {
		t.Fatalf("%v %+v", err, b)
	}
	b2, err := Reduce(b, ev(6, "conflict_rejected", nil))
	if err != nil || b2.HeadSeq != 6 || b2.StateVersion != 5 {
		t.Fatalf("%v %+v", err, b2)
	}
	if _, ok := b2.OpIDs["opconflict_rejected"]; ok {
		t.Fatal("conflict_rejected recorded op id")
	}
	b3, _ := Reduce(b2, ev(7, "eval_recorded", eventlog.CandidateData{CandidateID: "c1"}))
	if b3.StateVersion != 5 || b3.HeadSeq != 7 {
		t.Fatalf("%+v", b3)
	}
}

func TestUnknownEventErrors(t *testing.T) {
	if _, err := Reduce(New(), ev(1, "pr_merged", nil)); err == nil || !strings.Contains(err.Error(), "pr_merged") {
		t.Fatalf("got %v", err)
	}
}

func TestPlansKitCandidates(t *testing.T) {
	b := New()
	steps := []eventlog.Event{
		ev(1, "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}, PlanSHA256: "s"}),
		ev(2, "plan_approved", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p1"}}),
		ev(3, "kit_installed", eventlog.KitData{ItemID: "k1", Type: "skill"}),
		ev(4, "candidate_proposed", eventlog.CandidateData{CandidateID: "c1"}),
		ev(5, "candidate_promoted", eventlog.CandidateData{CandidateID: "c1"}),
	}
	var err error
	for _, e := range steps {
		if b, err = Reduce(b, e); err != nil {
			t.Fatal(err)
		}
	}
	if b.Plans["p1"].Status != "approved" || b.Kit["k1"] == nil || b.Candidates["c1"].Status != "promoted" {
		t.Fatalf("%+v", b)
	}
	b, err = Reduce(b, ev(6, "kit_removed", eventlog.KitData{ItemID: "k1"}))
	if err != nil || b.Kit["k1"] != nil {
		t.Fatal("kit not removed")
	}
	if _, err := Reduce(b, ev(7, "plan_approved", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "nope"}})); err == nil {
		t.Fatal("unknown plan accepted")
	}
}

func TestReduceDoesNotMutateInput(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	b.Effects["e1"] = &Effect{EffectID: "e1", Status: EffectProposed}
	before := b.Clone()
	if _, err := Reduce(b, ev(2, "claimed", task("t1"))); err != nil {
		t.Fatal(err)
	}
	if _, err := Reduce(b, ev(3, "effect_approved", eventlog.EffectData{EffectID: "e1"})); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(b, before) {
		t.Fatalf("input mutated: %+v", b.Tasks["t1"])
	}
}

func BenchmarkClone(b *testing.B) {
	bd := New()
	for i := 0; i < 10000; i++ {
		id := "t" + strconv.Itoa(i)
		bd.Tasks[id] = &Task{TaskID: id, PlanID: "p", Role: "engineer", Status: StatusQueued}
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = bd.Clone()
	}
}

func TestApplyErrorLeavesBoard(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	before := b.Clone()
	if err := Apply(&b, ev(9, "submitted", task("t1"))); err == nil {
		t.Fatal("want error")
	}
	if !reflect.DeepEqual(b, before) {
		t.Fatal("board changed on error")
	}
}

// Review #295-6: a yes from a non-human actor is rejected by the reducer.
func TestAgentApprovalRejected(t *testing.T) {
	b := boardWithEffect(EffectProposed, true)
	e := ev(5, "effect_approved", eventlog.EffectData{EffectID: "e1"})
	e.Actor = eventlog.Actor{Kind: "agent", ID: "r1"}
	if err := Apply(&b, e); err == nil {
		t.Fatal("agent approval accepted")
	}
	e.Data, _ = json.Marshal(eventlog.EffectData{EffectID: "e1", Attempting: true})
	b = boardWithEffect(EffectApproved, true)
	if err := Apply(&b, e); err != nil {
		t.Fatalf("attempt marker from agent: %v", err)
	}
}

func TestConfigApplied(t *testing.T) {
	b, err := Reduce(New(), ev(1, "config_applied", eventlog.ConfigData{ConfigSHA256: "abc", Changes: 2}))
	if err != nil || b.ConfigSHA256 != "abc" {
		t.Fatalf("%v %+v", err, b)
	}
	if _, err := Reduce(New(), ev(1, "config_applied", eventlog.ConfigData{})); err == nil {
		t.Fatal("config_applied without sha must be rejected")
	}
	b, _ = Reduce(New(), ev(7, "killswitch_engaged", eventlog.KillswitchData{}))
	if b.KillswitchSeq != 7 {
		t.Fatal(b.KillswitchSeq)
	}
}

func TestGitPinned(t *testing.T) {
	b := New()
	if b.GitConfigSHA256 != "" || b.PostMergeHookSHA256 != "" { // a log without git_pinned replays unpinned
		t.Fatalf("%+v", b)
	}
	b, err := Reduce(b, ev(1, "git_pinned", eventlog.GitPinData{ConfigSHA256: "cfg", PostMergeSHA256: "hook"}))
	if err != nil || b.GitConfigSHA256 != "cfg" || b.PostMergeHookSHA256 != "hook" {
		t.Fatalf("%v %+v", err, b)
	}
	// A re-pin with no hook clears the hook pin.
	b, err = Reduce(b, ev(2, "git_pinned", eventlog.GitPinData{ConfigSHA256: "cfg2"}))
	if err != nil || b.GitConfigSHA256 != "cfg2" || b.PostMergeHookSHA256 != "" {
		t.Fatalf("%v %+v", err, b)
	}
	if _, err := Reduce(New(), ev(1, "git_pinned", eventlog.GitPinData{})); err == nil {
		t.Fatal("git_pinned without a config digest must be rejected")
	}
}

// User decision 2026-11-15: an agent's yes is accepted only as an explicit self-approval.
func TestAgentSelfApproval(t *testing.T) {
	agent := eventlog.Actor{Kind: "agent", ID: "r1"}
	b := boardWithEffect(EffectProposed, true)
	e := ev(5, "effect_approved", eventlog.EffectData{EffectID: "e1", Approval: eventlog.Approval{ApprovedVia: "self",
		Actor: "agent:r1:m", Justification: "why", JustificationSHA256: "h"}})
	e.Actor = agent
	if err := Apply(&b, e); err != nil {
		t.Fatal(err)
	}
	ef := b.Effects["e1"]
	if ef.Status != EffectApproved || ef.ApprovedVia != "self" || ef.ApprovedBy != "r1" || ef.Justification != "why" || ef.JustificationSHA256 != "h" {
		t.Fatalf("%+v", ef)
	}
	b = boardWithEffect(EffectProposed, true)
	e = ev(5, "effect_approved", eventlog.EffectData{EffectID: "e1", Approval: eventlog.Approval{ApprovedVia: "chat"}})
	e.Actor = agent
	if Apply(&b, e) == nil {
		t.Fatal("agent posing as a human yes accepted")
	}
	e = ev(5, "effect_approved", eventlog.EffectData{EffectID: "e1", Approval: eventlog.Approval{ApprovedVia: "self"}})
	if Apply(&b, e) == nil {
		t.Fatal("self approval from a human actor accepted")
	}
}

// D10: a yes the kind's floor demanded (requires_human, recorded at proposal) is a human yes:
// the reducer refuses an agent's self-approval of it, even one an older approve path wrote.
func TestRequiresHumanRefusesSelfApproval(t *testing.T) {
	b := New()
	if err := Apply(&b, ev(1, "effect_proposed", eventlog.EffectData{EffectID: "e1", Kind: "k", NeedsYes: true, RequiresHuman: true})); err != nil {
		t.Fatal(err)
	}
	if !b.Effects["e1"].RequiresHuman {
		t.Fatalf("%+v", b.Effects["e1"])
	}
	self := ev(2, "effect_approved", eventlog.EffectData{EffectID: "e1", Approval: eventlog.Approval{ApprovedVia: "self",
		Actor: "agent:r1:m", Justification: "why", JustificationSHA256: "h"}})
	self.Actor = eventlog.Actor{Kind: "agent", ID: "r1"}
	if err := Apply(&b, self); err == nil || !strings.Contains(err.Error(), "effect e1: human approval required") {
		t.Fatalf("self approval of a requires_human effect: %v", err)
	}
	if b.Effects["e1"].Status != EffectProposed {
		t.Fatalf("%+v", b.Effects["e1"])
	}
	if err := Apply(&b, ev(3, "effect_approved", eventlog.EffectData{EffectID: "e1", Approval: eventlog.Approval{ApprovedVia: "chat"}})); err != nil {
		t.Fatalf("human yes: %v", err)
	}
	// Without the flag a self-approval folds as before (plan-tier self-approval is unchanged).
	b = boardWithEffect(EffectProposed, true)
	self.Seq = 5
	if err := Apply(&b, self); err != nil {
		t.Fatal(err)
	}
}

func TestClaimedRecordsWorkerTokenSHA(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	d := eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}, WorkerTokenSHA256: "abc"}
	if err := Apply(&b, ev(1, "claimed", d)); err != nil {
		t.Fatal(err)
	}
	if b.Tasks["t1"].WorkerTokenSHA256 != "abc" {
		t.Fatal(b.Tasks["t1"])
	}
}

func TestLegacyMovesOnlyForImporter(t *testing.T) {
	rows := []struct{ from, typ, want string }{
		{StatusVerifiedPass, "requeued", StatusQueued},
		{StatusVerifiedPass, "blocked", StatusBlocked},
		{StatusVerifiedPass, "submitted", StatusSubmitted},
		{StatusBlocked, "verified_pass", StatusVerifiedPass},
	}
	for _, r := range rows {
		e := ev(5, r.typ, task("t1"))
		if _, err := Reduce(boardWithTask(r.from, 1), e); err == nil {
			t.Errorf("%s from %s allowed for a live actor", r.typ, r.from)
		}
		e.Actor = eventlog.Actor{Kind: "system", ID: ImportActorID}
		ib := boardWithTask(r.from, 1)
		ib.ImportEndSeq = 5
		nb, err := Reduce(ib, e)
		if err != nil || nb.Tasks["t1"].Status != r.want {
			t.Errorf("import %s from %s: %v", r.typ, r.from, err)
		}
	}
	// live verified_pass -> blocked_human only with a PR park code
	for _, c := range []string{"PR_CONFLICT", "PR_SUPERSEDED", "PR_CLOSED", "PR_MERGED_OUTSIDE"} {
		d := eventlog.RunData{TaskRef: task("t1")}
		d.ErrorCode = c
		nb, err := Reduce(boardWithTask(StatusVerifiedPass, 1), ev(5, "blocked_human", d))
		if err != nil || nb.Tasks["t1"].Status != StatusBlockedHuman || nb.Tasks["t1"].LastError != c {
			t.Errorf("%s: %v", c, err)
		}
	}
	for _, c := range []string{"", "GATE_FAILED"} {
		d := eventlog.RunData{TaskRef: task("t1")}
		d.ErrorCode = c
		if _, err := Reduce(boardWithTask(StatusVerifiedPass, 1), ev(5, "blocked_human", d)); err == nil {
			t.Errorf("code %q parked a verified_pass task", c)
		}
	}
	// plan re-added after approval (v2 plan_revised) only for the importer
	b := New()
	b.ImportEndSeq = 6
	b.Plans["p"] = &Plan{PlanID: "p", Status: "approved"}
	e := ev(6, "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "p"}})
	if _, err := Reduce(b, e); err == nil {
		t.Error("re-add approved plan allowed live")
	}
	e.Actor = eventlog.Actor{Kind: "system", ID: ImportActorID}
	if nb, err := Reduce(b, e); err != nil || nb.Plans["p"].Status != "draft" {
		t.Errorf("import re-add: %v", err)
	}
}

func TestLegacyMovesOnlyWithinImportRange(t *testing.T) {
	imp := eventlog.Actor{Kind: "system", ID: ImportActorID}
	b := New()
	a := ev(1, "imported_v2", map[string]any{"v2_head_sha256": "h", "v3_events": 3})
	a.Actor = imp
	if err := Apply(&b, a); err != nil || b.ImportEndSeq != 3 {
		t.Fatal(err, b.ImportEndSeq)
	}
	b.Tasks["t1"] = &Task{TaskID: "t1", Status: StatusVerifiedPass, Attempt: 1}
	e := ev(4, "requeued", task("t1"))
	e.Actor = imp
	if _, err := Reduce(b, e); err == nil {
		t.Fatal("system/import-v2 event after the import range used a legacy move")
	}
	e.Seq = 3
	if _, err := Reduce(b, e); err != nil {
		t.Fatal(err)
	}
	// an imported_v2 that is not the log's first event sets no range
	nb := New()
	a.Seq = 9
	_ = Apply(&nb, a)
	if nb.ImportEndSeq != 0 {
		t.Fatal(nb.ImportEndSeq)
	}
}

func TestPlanReviewReduce(t *testing.T) {
	pd := func(d eventlog.PlanData) eventlog.PlanData { d.PlanID = "p"; return d }
	b := New()
	b, err := Reduce(b, ev(1, "plan_added", pd(eventlog.PlanData{Reason: "planner:t"})))
	if err != nil || b.Plans["p"].Origin != "planner" {
		t.Fatalf("origin: %v %+v", err, b.Plans["p"])
	}
	if hb, _ := Reduce(New(), ev(1, "plan_added", pd(eventlog.PlanData{}))); hb.Plans["p"].Origin != "" {
		t.Error("human plan has origin")
	}
	b, err = Reduce(b, ev(2, "plan_reviewed", pd(eventlog.PlanData{ReviewVerdict: "BLOCK", FindingsSHA256: "X", BlockerCount: 2, NoteCount: 3, ReviewedSHA256: "r", ReviewerModel: "m"})))
	if err != nil {
		t.Fatal(err)
	}
	if p := b.Plans["p"]; p.Status != "reviewed" || p.Review == nil || p.Review.Verdict != "BLOCK" || p.Review.FindingsSHA256 != "X" || p.Review.BlockerCount != 2 {
		t.Errorf("review not reduced: %+v", p)
	}
	if _, err := Reduce(b, ev(3, "plan_reviewed", pd(eventlog.PlanData{}))); err == nil {
		t.Error("re-review of reviewed plan allowed")
	}
	ab, _ := Reduce(b, ev(3, "plan_approved", pd(eventlog.PlanData{})))
	if _, err := Reduce(ab, ev(4, "plan_reviewed", pd(eventlog.PlanData{}))); err == nil {
		t.Error("review of approved plan allowed")
	}
	rb, _ := Reduce(b, ev(3, "plan_rejected", pd(eventlog.PlanData{})))
	if _, err := Reduce(rb, ev(4, "plan_approved", pd(eventlog.PlanData{}))); err == nil {
		t.Error("approve of rejected plan allowed")
	}
	imp := eventlog.Actor{Kind: "system", ID: ImportActorID}
	rb.ImportEndSeq = 5
	e := ev(4, "plan_approved", pd(eventlog.PlanData{}))
	e.Actor = imp
	if nb, err := Reduce(rb, e); err != nil || nb.Plans["p"].Status != "approved" {
		t.Errorf("import approve: %v", err)
	}
	ab.ImportEndSeq = 5
	e = ev(4, "plan_reviewed", pd(eventlog.PlanData{}))
	e.Actor = imp
	if _, err := Reduce(ab, e); err != nil {
		t.Errorf("import review: %v", err)
	}
}

func TestUnblockTargetAndCancelVerifiedPass(t *testing.T) {
	for _, r := range []struct{ code, want string }{{"PR_CLOSED", StatusVerifiedPass}, {"PR_CONFLICT", StatusQueued}, {"PR_SUPERSEDED", StatusQueued}, {"PR_MERGED_OUTSIDE", StatusQueued}} {
		b := boardWithTask(StatusVerifiedPass, 1)
		b.Tasks["t1"].VerifiedSHA = "abc"
		d := eventlog.RunData{TaskRef: task("t1")}
		d.ErrorCode, d.Message = r.code, "PR #7 x"
		b, err := Reduce(b, ev(5, "blocked_human", d))
		if err != nil || b.Tasks["t1"].LastMessage != "PR #7 x" {
			t.Fatal(err, b.Tasks["t1"])
		}
		b, err = Reduce(b, ev(6, "unblocked", task("t1")))
		if err != nil || b.Tasks["t1"].Status != r.want || b.Tasks["t1"].LastError != "" {
			t.Errorf("%s: %v %+v", r.code, err, b.Tasks["t1"])
		}
	}
	// PR_CLOSED without a verified sha re-verifies
	b := boardWithTask(StatusBlockedHuman, 1)
	b.Tasks["t1"].LastError = "PR_CLOSED"
	if nb, err := Reduce(b, ev(6, "unblocked", task("t1"))); err != nil || nb.Tasks["t1"].Status != StatusQueued {
		t.Errorf("no sha: %v", err)
	}
	if nb, err := Reduce(boardWithTask(StatusVerifiedPass, 1), ev(6, "task_cancelled", task("t1"))); err != nil || nb.Tasks["t1"].Status != StatusCancelled {
		t.Errorf("cancel: %v", err)
	}
}

func TestPlanRevisedOnlyFromDraftOrReviewed(t *testing.T) {
	for _, st := range []string{"approved", "rejected"} {
		b := New()
		b.Plans["p"] = &Plan{PlanID: "p", Status: st}
		ev := eventlog.Event{Type: "plan_revised", Data: json.RawMessage(`{"plan_id":"p","plan_sha256":"x"}`)}
		if err := apply(&b, ev); err == nil {
			t.Fatalf("revised from %s", st)
		}
	}
}

// AC-T4: a task without deps marshals with no depends_on key.
func TestTaskJSONOmitsEmptyDependsOn(t *testing.T) {
	b, err := json.Marshal(Task{TaskID: "t1", Status: StatusQueued})
	if err != nil || strings.Contains(string(b), "depends_on") {
		t.Fatalf("%v %s", err, b)
	}
}

// AC-T16: effect_proposed{base} + effect_executed sets ReleasedBase, and replaying the log reproduces it.
func TestReleasedBaseReplay(t *testing.T) {
	evs := []eventlog.Event{
		ev(1, "task_queued", task("t1")),
		ev(2, "claimed", task("t1")),
		ev(3, "submitted", task("t1")),
		ev(4, "verified_pass", task("t1")),
		ev(5, "effect_proposed", eventlog.EffectData{EffectID: "e1", Kind: "k", TaskID: "t1", Base: "dev"}),
		ev(6, "effect_executed", eventlog.EffectData{EffectID: "e1", Kind: "k", TaskID: "t1"}),
	}
	replay := func() Board {
		b := New()
		for _, e := range evs {
			var err error
			if b, err = Reduce(b, e); err != nil {
				t.Fatalf("seq %d %s: %v", e.Seq, e.Type, err)
			}
		}
		return b
	}
	first, second := replay(), replay()
	if tk := first.Tasks["t1"]; tk.Status != StatusReleased || tk.ReleasedBase != "dev" {
		t.Fatalf("%+v", tk)
	}
	if !reflect.DeepEqual(first.Tasks["t1"], second.Tasks["t1"]) {
		t.Fatal("replay differs")
	}
}

// AC-T20: the reducer accepts verified_pass -> blocked_human for the dependency base codes,
// and still refuses an arbitrary code.
func TestPRParkCodesDependencyBase(t *testing.T) {
	for code, ok := range map[string]bool{"DEPENDENCY_BASE_UNKNOWN": true, "DEPENDENCY_BASE_MISMATCH": true, "BASE_NOT_ALLOWED": true, "OTHER": false} {
		got, err := Reduce(boardWithTask(StatusVerifiedPass, 1), ev(2, "blocked_human", eventlog.RunData{TaskRef: task("t1"), ErrorCode: code}))
		if ok && (err != nil || got.Tasks["t1"].Status != StatusBlockedHuman || got.Tasks["t1"].LastError != code) {
			t.Errorf("%s: %v %+v", code, err, got.Tasks["t1"])
		}
		if !ok && err == nil {
			t.Errorf("%s: accepted", code)
		}
	}
}

func TestMergeEvidenceReduce(t *testing.T) {
	clean := true
	b := boardWithTask(StatusSubmitted, 1)
	d := eventlog.RunData{TaskRef: task("t1"), VerifiedSHA: "abc", MergeBase: "main", MergeClean: &clean,
		ChangedFiles: []string{"a.go"}, MergeCheckedAt: "2026-11-18T00:00:00Z"}
	b, err := Reduce(b, ev(5, "verified_pass", d))
	if err != nil {
		t.Fatal(err)
	}
	m := b.Tasks["t1"].Merge
	if m == nil || m.Base != "main" || m.Clean == nil || !*m.Clean || !reflect.DeepEqual(m.ChangedFiles, []string{"a.go"}) || m.CheckedAt == "" {
		t.Fatalf("merge = %+v", m)
	}
	// reopened PR keeps the evidence (same head)
	pd := eventlog.RunData{TaskRef: task("t1")}
	pd.ErrorCode = "PR_CLOSED"
	b, _ = Reduce(b, ev(6, "blocked_human", pd))
	b, err = Reduce(b, ev(7, "unblocked", task("t1")))
	if err != nil || b.Tasks["t1"].Status != StatusVerifiedPass || b.Tasks["t1"].Merge == nil {
		t.Fatalf("reopened: %v %+v", err, b.Tasks["t1"])
	}
	// a second attempt: submitted clears, verified_pass without fields stays nil
	b.Tasks["t1"].Status = StatusClaimed
	b, err = Reduce(b, ev(8, "submitted", task("t1")))
	if err != nil || b.Tasks["t1"].Merge != nil {
		t.Fatalf("submitted kept merge: %v", err)
	}
	b, err = Reduce(b, ev(9, "verified_pass", eventlog.RunData{TaskRef: task("t1"), VerifiedSHA: "def"}))
	if err != nil || b.Tasks["t1"].Merge != nil {
		t.Fatalf("old-format verified_pass: %v %+v", err, b.Tasks["t1"].Merge)
	}
	// v2 import blocked -> verified_pass gives nil
	ib := boardWithTask(StatusBlocked, 1)
	ib.Tasks["t1"].Merge = &MergeEvidence{Base: "x"}
	ib.ImportEndSeq = 5
	ie := ev(5, "verified_pass", task("t1"))
	ie.Actor = eventlog.Actor{Kind: "system", ID: ImportActorID}
	if nb, err := Reduce(ib, ie); err != nil || nb.Tasks["t1"].Merge != nil {
		t.Fatalf("import: %v", err)
	}
}

// TestRunDataOldDecoderIgnoresMergeFields: an older binary's RunData decodes a new event.
func TestRunDataOldDecoderIgnoresMergeFields(t *testing.T) {
	clean := false
	raw, _ := json.Marshal(eventlog.RunData{TaskRef: task("t1"), VerifiedSHA: "abc", MergeBase: "main", MergeClean: &clean, ChangedFiles: []string{"a"}})
	var old struct {
		TaskID      string `json:"task_id"`
		VerifiedSHA string `json:"verified_sha"`
	}
	if err := json.Unmarshal(raw, &old); err != nil || old.VerifiedSHA != "abc" || old.TaskID != "t1" {
		t.Fatal(err, old)
	}
	if !strings.Contains(string(raw), `"merge_clean":false`) {
		t.Fatalf("merge_clean false must serialize: %s", raw)
	}
}

func autoApproveEv(seq uint64, kind string, d eventlog.AutoApproveData) eventlog.Event {
	e := ev(seq, "task_auto_approve_set", d)
	e.Actor.Kind = kind
	e.TS = time.Unix(1700000000+int64(seq), 0).UTC()
	return e
}

func TestAutoApproveSetRoundTripAndSeq(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	b, err := Reduce(b, autoApproveEv(1, "human", eventlog.AutoApproveData{TaskRef: task("t1"), Enabled: true}))
	if err != nil {
		t.Fatal(err)
	}
	a := b.Tasks["t1"].AutoApprove
	if !a.Enabled || a.Ceiling != CeilingReversible || a.SetBy != "u" || a.SetAt.IsZero() || b.Tasks["t1"].AutoApproveSeq != 1 {
		t.Fatalf("got %+v seq %d", a, b.Tasks["t1"].AutoApproveSeq)
	}
	b, err = Reduce(b, autoApproveEv(2, "human", eventlog.AutoApproveData{TaskRef: task("t1"), Enabled: true, Ceiling: CeilingFinancial}))
	if err != nil {
		t.Fatal(err)
	}
	if b.Tasks["t1"].AutoApprove.Ceiling != CeilingFinancial || b.Tasks["t1"].AutoApproveSeq != 2 {
		t.Fatalf("got %+v", b.Tasks["t1"])
	}
	b, err = Reduce(b, autoApproveEv(3, "human", eventlog.AutoApproveData{TaskRef: task("t1")}))
	if err != nil || b.Tasks["t1"].AutoApprove.Enabled || b.Tasks["t1"].AutoApproveSeq != 3 {
		t.Fatalf("off: %v %+v", err, b.Tasks["t1"])
	}
	if _, err := Reduce(b, autoApproveEv(4, "human", eventlog.AutoApproveData{TaskRef: task("t1"), Ceiling: "bogus"})); err == nil {
		t.Fatal("bogus ceiling accepted")
	}
}

func TestAutoApproveRejectsNonHuman(t *testing.T) {
	for _, kind := range []string{"agent", "system"} {
		b := boardWithTask(StatusQueued, 0)
		_, err := Reduce(b, autoApproveEv(1, kind, eventlog.AutoApproveData{TaskRef: task("t1"), Enabled: true}))
		var ee *efkerr.Error
		if !errors.As(err, &ee) || ee.Code != "AUTO_APPROVE_HUMAN_ONLY" || ee.Remediation == "" {
			t.Fatalf("%s: %v", kind, err)
		}
		if b.Tasks["t1"].AutoApprove.Enabled || b.Tasks["t1"].AutoApproveSeq != 0 {
			t.Fatal("board mutated")
		}
	}
}

func TestAutoApproveClosedTask(t *testing.T) {
	for _, st := range []string{StatusReleased, StatusCancelled} {
		b := boardWithTask(st, 1)
		b.Tasks["t1"].AutoApprove = AutoApprove{Enabled: true, Ceiling: CeilingIrreversible}
		_, err := Reduce(b, autoApproveEv(1, "human", eventlog.AutoApproveData{TaskRef: task("t1")}))
		var ee *efkerr.Error
		if !errors.As(err, &ee) || ee.Code != "TASK_CLOSED" || ee.Remediation == "" {
			t.Fatalf("%s: %v", st, err)
		}
		// Reading a closed task's flag is allowed and unchanged.
		if !b.Tasks["t1"].AutoApprove.Enabled {
			t.Fatal("flag lost")
		}
	}
}

func TestAutoApproveSurvivesReplay(t *testing.T) {
	events := []eventlog.Event{
		ev(1, "task_queued", task("t1")),
		autoApproveEv(2, "human", eventlog.AutoApproveData{TaskRef: task("t1"), Enabled: true, Ceiling: CeilingIrreversible}),
		ev(3, "claimed", task("t1")),
		ev(4, "submitted", task("t1")),
		ev(5, "verified_pass", task("t1")),
		ev(6, "effect_proposed", eventlog.EffectData{TaskRef: task("t1"), EffectID: "e1", Kind: "k"}),
		ev(7, "effect_executed", eventlog.EffectData{TaskRef: task("t1"), EffectID: "e1"}),
	}
	b := New()
	for _, e := range events {
		var err error
		if b, err = Reduce(b, e); err != nil {
			t.Fatal(err)
		}
	}
	tk := b.Tasks["t1"]
	if tk.Status != StatusReleased || !tk.AutoApprove.Enabled || tk.AutoApprove.Ceiling != CeilingIrreversible || tk.AutoApproveSeq != 1 {
		t.Fatalf("%+v", tk)
	}
	raw, _ := json.Marshal(b)
	var back Board
	if err := json.Unmarshal(raw, &back); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(back.Tasks["t1"].AutoApprove, tk.AutoApprove) {
		t.Fatalf("json round trip: %+v vs %+v", back.Tasks["t1"].AutoApprove, tk.AutoApprove)
	}
}

func grantEv(seq uint64, id, reason string, g *eventlog.RequestGrant, kind string) eventlog.Event {
	e := ev(seq, "plan_added", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: id}, PlanSHA256: "s", Reason: reason, Grant: g})
	e.Actor.Kind = kind
	return e
}

func goodGrant() *eventlog.RequestGrant {
	return &eventlog.RequestGrant{Ceiling: "irreversible", ApprovalSHA256: "a", Approval: eventlog.Approval{ApprovedVia: "app", Confirm: "t"}}
}

func TestRequestGrantRecordedCopiedRevokedAndForgeryRefused(t *testing.T) {
	b := New()
	if err := Apply(&b, grantEv(1, "ask-x", "", goodGrant(), "human")); err != nil {
		t.Fatal(err)
	}
	g := b.Plans["ask-x"].RequestGrant
	if g == nil || g.Ceiling != "irreversible" || g.ApprovedVia != "app" || g.GrantedBy != "u" || g.From != "" {
		t.Fatalf("%+v", g)
	}
	b.Tasks["ask-x.plan"] = &Task{TaskID: "ask-x.plan", PlanID: "ask-x", Status: StatusSubmitted}
	// copy: payload grant is a marker; the copied value comes from the board.
	if err := Apply(&b, grantEv(2, "x", "planner:ask-x.plan", &eventlog.RequestGrant{Ceiling: "financial"}, "human")); err != nil {
		t.Fatal(err)
	}
	if c := b.Plans["x"].RequestGrant; c == nil || c.Ceiling != "irreversible" || c.From != "ask-x" {
		t.Fatalf("%+v", c)
	}
	// revise keeps it
	if err := Apply(&b, ev(3, "plan_revised", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "x"}, PlanSHA256: "s2"})); err != nil {
		t.Fatal(err)
	}
	if b.Plans["x"].RequestGrant == nil {
		t.Fatal("revise dropped grant")
	}
	if err := Apply(&b, ev(4, "plan_approved", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "x"}})); err != nil {
		t.Fatal(err)
	}
	if err := Apply(&b, ev(5, "plan_autonomy_revoked", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "x"}})); err != nil {
		t.Fatal(err)
	}
	if b.Plans["x"].RequestGrant != nil {
		t.Fatal("revoke kept grant")
	}
	b.Tasks["ask-y.plan"] = &Task{TaskID: "ask-y.plan", PlanID: "ask-y"}
	b.Tasks["ask-x.plan"].PlanID = "ask-x"
	bad := []eventlog.Event{
		grantEv(6, "ask-a", "", goodGrant(), "agent"),                                     // agent actor
		grantEv(6, "plain", "", goodGrant(), "human"),                                     // not ask-
		grantEv(6, "ask-b", "", &eventlog.RequestGrant{Ceiling: "irreversible"}, "human"), // no proof
		grantEv(6, "ask-c", "", &eventlog.RequestGrant{Ceiling: "bogus", ApprovalSHA256: "a", Approval: eventlog.Approval{ApprovedVia: "app", Confirm: "t"}}, "human"),
		grantEv(6, "y", "planner:ask-y.plan", goodGrant(), "human"),     // ask plan has no grant
		grantEv(6, "other", "planner:ask-x.plan", goodGrant(), "human"), // id mismatch
		grantEv(6, "ask-d", "", &eventlog.RequestGrant{Ceiling: "reversible", ApprovalSHA256: "a", Approval: eventlog.Approval{ApprovedVia: "self", Confirm: "t"}}, "human"),
	}
	for i, e := range bad {
		var ee *efkerr.Error
		if err := Apply(&b, e); !errors.As(err, &ee) || ee.Code != "GRANT_INVALID" {
			t.Errorf("case %d: %v", i, err)
		}
	}
}

// Only a human approves a plan the planner wrote for a request. An older efk wrote review approvals
// of such plans only when they carried a request grant (#326 excluded planner plans; #456 added the
// grant exception), so refusing the rest keeps every old log replayable.
func TestReviewNeverApprovesPlannerPlanWithoutGrant(t *testing.T) {
	pd := func(d eventlog.PlanData) eventlog.PlanData { d.PlanID = "p"; return d }
	b, err := Reduce(New(), ev(1, "plan_added", pd(eventlog.PlanData{Reason: "planner:t"})))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Reduce(b, ev(2, "plan_approved", pd(eventlog.PlanData{ApprovedVia: "plan_review"}))); err == nil || !strings.Contains(err.Error(), "PLAN_APPROVAL_HUMAN_ONLY") {
		t.Fatalf("a review approved a request's plan: %v", err)
	}
	if nb, err := Reduce(b, ev(2, "plan_approved", pd(eventlog.PlanData{ApprovedVia: "app"}))); err != nil || nb.Plans["p"].Status != "approved" {
		t.Fatalf("a human approval was refused: %v", err)
	}
	hb, _ := Reduce(New(), ev(1, "plan_added", pd(eventlog.PlanData{})))
	if nb, err := Reduce(hb, ev(2, "plan_approved", pd(eventlog.PlanData{ApprovedVia: "plan_review"}))); err != nil || nb.Plans["p"].Status != "approved" {
		t.Fatalf("a review approval of a human-added plan was refused: %v", err)
	}
	// Replay: an older efk's review approval of a granted planner plan still folds.
	gb := New()
	if err := Apply(&gb, grantEv(1, "ask-x", "", goodGrant(), "human")); err != nil {
		t.Fatal(err)
	}
	gb.Tasks["ask-x.plan"] = &Task{TaskID: "ask-x.plan", PlanID: "ask-x", Status: StatusSubmitted}
	if err := Apply(&gb, grantEv(2, "x", "planner:ask-x.plan", &eventlog.RequestGrant{Ceiling: "financial"}, "human")); err != nil {
		t.Fatal(err)
	}
	if err := Apply(&gb, ev(3, "plan_approved", eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "x"}, ApprovedVia: "plan_review"})); err != nil || gb.Plans["x"].Status != "approved" {
		t.Fatalf("an old log's granted review approval no longer replays: %v", err)
	}
}

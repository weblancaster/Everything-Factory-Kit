package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// The applied effects.git.merge_pr.tier is a floor (D1, D2, D10): REVIEWED waits for a human
// unless the task carries a human-set grant, HUMAN always waits, AUTO adds nothing, and a yes a
// floor demands is a human yes.

// floorGH answers gh like GitHub: pr create opens PR #1, pr view (added by fakeGHBin) is green on
// main, pr merge succeeds.
const floorGH = `if [ "$2" = create ]; then echo https://github.com/o/r/pull/1; fi; exit 0`

// checksPendingGH answers pr view with CI still running.
const checksPendingGH = `if [ "$2" = view ]; then echo '{"baseRefName":"main","statusCheckRollup":[{"name":"ci","status":"IN_PROGRESS","conclusion":""}]}'; exit 0; fi
if [ "$2" = create ]; then echo https://github.com/o/r/pull/1; fi; exit 0`

// ghMerge1 is `gh pr merge 1 …` in the fake gh log (one argument per line).
const ghMerge1 = "pr\nmerge\n1\n"

const mergeA1 = "merge-p.a-a1"

// floorRig drives plan task p.a (plan tier planTier; applied git.merge_pr.tier mergeTier, "" for
// none) to verified_pass with the daemon, registers the verbs the floor cases use and returns the
// registry and the fake gh log.
func floorRig(t *testing.T, planTier, mergeTier string) (*effect.Registry, string) {
	t.Helper()
	reg, _ := daemonSetupFloor(t, planTier, mergeTier)
	for v, f := range map[string]VerbFunc{"release": Release(reg, sdlc.PRGates{}), "task": TaskAdd(reg),
		"overview": Overview(reg), "approvals": Approvals} {
		Register(v, f)
	}
	t.Setenv("HOME", t.TempDir()) // the overview reads daemon service files under HOME
	rec := fakeGHBin(t, floorGH)
	for i := 0; i < 3 && task(t, "p.a").Status != board.StatusVerifiedPass; i++ {
		if c, out, e := run(t, human, "daemon", "--once"); c != 0 {
			t.Fatalf("%d %s %s", c, out, e)
		}
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v", tk)
	}
	return reg, rec
}

func ghLog(t *testing.T, rec string) string {
	t.Helper()
	b, err := os.ReadFile(rec)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return string(b)
}

func floorEffect(t *testing.T, id string) board.Effect {
	t.Helper()
	b, err := store.Open(".factory", store.Options{}).Board(context.Background())
	if err != nil || b.Effects[id] == nil {
		t.Fatalf("no effect %s: %v", id, err)
	}
	return *b.Effects[id]
}

func releaseTask(t *testing.T) (int, string, string) {
	t.Helper()
	return run(t, human, "release", "p.a")
}

func wantApprovalRequired(t *testing.T) {
	t.Helper()
	if c, out, e := releaseTask(t); c == 0 || !strings.Contains(e, "APPROVAL_REQUIRED") {
		t.Fatalf("release: %d %s %s", c, out, e)
	}
}

func wantMerged(t *testing.T, rec string) {
	t.Helper()
	if c, out, e := releaseTask(t); c != 0 || !strings.Contains(out, `"status":"executed"`) {
		t.Fatalf("release: %d %s %s", c, out, e)
	}
	if !strings.Contains(ghLog(t, rec), ghMerge1) {
		t.Fatalf("no gh pr merge 1: %s", ghLog(t, rec))
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusReleased {
		t.Fatalf("%+v", tk)
	}
}

// pendingIDs maps each `efk pending` item id to its token ("" for items without one).
func pendingIDs(t *testing.T) map[string]string {
	t.Helper()
	c, out, e := run(t, human, "pending")
	if c != 0 {
		t.Fatalf("pending: %d %s", c, e)
	}
	m := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		var it struct{ ID, Token string }
		if json.Unmarshal([]byte(line), &it) == nil && it.ID != "" {
			m[it.ID] = it.Token
		}
	}
	return m
}

// needsYouIDs lists the item ids of the overview's needs_you bucket (the desktop Needs you list).
func needsYouIDs(t *testing.T) []string {
	t.Helper()
	c, out, e := run(t, human, "overview", "--json")
	if c != 0 {
		t.Fatalf("overview: %d %s", c, e)
	}
	var ov struct {
		OffPath []struct {
			ID    string `json:"id"`
			Items []struct {
				ID string `json:"id"`
			} `json:"items"`
		} `json:"off_path"`
	}
	if err := json.Unmarshal([]byte(out), &ov); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, bk := range ov.OffPath {
		if bk.ID == "needs_you" {
			for _, it := range bk.Items {
				ids = append(ids, it.ID)
			}
		}
	}
	return ids
}

// approveEffect is the human's `efk approve effect:<id> --confirm <token> --quote "yes"`.
func approveEffect(t *testing.T, id string) {
	t.Helper()
	tok := pendingIDs(t)["effect:"+id]
	if tok == "" {
		t.Fatalf("effect:%s is not pending with a token", id)
	}
	if c, out, e := run(t, human, "approve", "effect:"+id, "--confirm", tok, "--quote", "yes"); c != 0 {
		t.Fatalf("approve: %d %s %s", c, out, e)
	}
}

// grantAutoApprove is the human's `efk task auto-approve <id> on --confirm <token> --quote "yes"`.
func grantAutoApprove(t *testing.T, id string) {
	t.Helper()
	c, out, e := run(t, human, "task", "auto-approve", id, "on")
	var p struct {
		Token string `json:"token"`
	}
	if c != 0 || json.Unmarshal([]byte(out), &p) != nil || p.Token == "" {
		t.Fatalf("preview: %d %s %s", c, out, e)
	}
	if c, out, e := run(t, human, "task", "auto-approve", id, "on", "--confirm", p.Token, "--quote", "yes"); c != 0 {
		t.Fatalf("grant: %d %s %s", c, out, e)
	}
}

var mergeLine = regexp.MustCompile(`(?m)^  git\.merge_pr: \{.*\}$`)

// applyMergeTier sets git.merge_pr's tier in efk.yaml ("" removes it) and applies it as a human.
func applyMergeTier(t *testing.T, tier string) {
	t.Helper()
	b, err := os.ReadFile(".factory/efk.yaml")
	if err != nil {
		t.Fatal(err)
	}
	merge := "  git.merge_pr: {enabled: true}"
	if tier != "" {
		merge = "  git.merge_pr: {enabled: true, tier: " + tier + "}"
	}
	if !mergeLine.Match(b) {
		t.Fatalf("no git.merge_pr line: %s", b)
	}
	if err := os.WriteFile(".factory/efk.yaml", mergeLine.ReplaceAll(b, []byte(merge)), 0o644); err != nil {
		t.Fatal(err)
	}
	if c, _, e := run(t, human, "apply", "--confirm", token(t, "config"), "--quote", "apply it"); c != 0 {
		t.Fatal(e)
	}
}

// (a) AC1: a REVIEWED floor makes the merge wait for a human, even at plan tier REVIEWED.
func TestReleaseFloorReviewedWaits(t *testing.T) {
	_, rec := floorRig(t, "REVIEWED", "REVIEWED")
	wantApprovalRequired(t)
	if strings.Contains(ghLog(t, rec), "pr\nmerge\n") {
		t.Fatalf("merged without a yes: %s", ghLog(t, rec))
	}
	if ef := floorEffect(t, mergeA1); ef.Status != board.EffectProposed || !ef.NeedsYes || !ef.RequiresHuman {
		t.Fatalf("%+v", ef)
	}
	if tok, ok := pendingIDs(t)["effect:"+mergeA1]; !ok || tok == "" {
		t.Fatalf("effect:%s not pending with a token", mergeA1)
	}
}

// (b) AC2: after the human's yes, release merges; the approved effect leaves every Needs-you
// surface (efk pending and the overview's needs_you).
func TestReleaseFloorApproveThenMerge(t *testing.T) {
	_, rec := floorRig(t, "REVIEWED", "REVIEWED")
	wantApprovalRequired(t)
	if !slices.Contains(needsYouIDs(t), "effect:"+mergeA1) {
		t.Fatalf("needs_you lacks the waiting merge: %v", needsYouIDs(t))
	}
	approveEffect(t, mergeA1)
	if _, ok := pendingIDs(t)["effect:"+mergeA1]; ok {
		t.Fatal("approved effect still in efk pending")
	}
	if ids := needsYouIDs(t); slices.Contains(ids, "effect:"+mergeA1) {
		t.Fatalf("approved effect still in needs_you: %v", ids)
	}
	wantMerged(t, rec)
	// The yes was the human's: the execution record is written exactly as before (no policy fields).
	if _, d := attemptOf(t, mergeA1); d.ApprovedVia != "" || d.Basis != "" {
		t.Fatalf("attempting effect_approved after a human yes: %+v", d)
	}
}

// attemptOf is the attempting effect_approved (the execution record) of effect id.
func attemptOf(t *testing.T, id string) (eventlog.Event, eventlog.EffectData) {
	t.Helper()
	for _, ev := range events(t) {
		var d eventlog.EffectData
		if ev.Type == "effect_approved" && json.Unmarshal(ev.Data, &d) == nil && d.EffectID == id && d.Attempting {
			return ev, d
		}
	}
	t.Fatalf("no attempting effect_approved for %s", id)
	return eventlog.Event{}, eventlog.EffectData{}
}

// (c) AC3, AC7: a human-set grant made before the merge is proposed waives a REVIEWED floor; the
// execution is recorded as a policy approval on the task's grant.
func TestReleaseFloorGrantBeforeProposal(t *testing.T) {
	_, rec := floorRig(t, "REVIEWED", "REVIEWED")
	grantAutoApprove(t, "p.a")
	wantMerged(t, rec)
	for _, ev := range events(t) {
		var d eventlog.EffectData
		if ev.Type == "effect_approved" && json.Unmarshal(ev.Data, &d) == nil && d.EffectID == mergeA1 && !d.Attempting {
			t.Fatalf("a yes was recorded: %s", ev.Data)
		}
	}
	if _, d := attemptOf(t, mergeA1); d.ApprovedVia != "policy" || d.Basis != policy.BasisTaskGrant {
		t.Fatalf("attempting effect_approved: %+v", d)
	}
}

// (d) AC3: a HUMAN floor always waits, whatever the task's grant.
func TestReleaseFloorHumanIgnoresGrant(t *testing.T) {
	_, rec := floorRig(t, "REVIEWED", "HUMAN")
	grantAutoApprove(t, "p.a")
	wantApprovalRequired(t)
	if strings.Contains(ghLog(t, rec), "pr\nmerge\n") {
		t.Fatal(ghLog(t, rec))
	}
	if ef := floorEffect(t, mergeA1); !ef.RequiresHuman {
		t.Fatalf("%+v", ef)
	}
	if _, ok := pendingIDs(t)["effect:"+mergeA1]; !ok {
		t.Fatal("not pending")
	}
}

// (e) AC3, AC7: an AUTO floor adds nothing: a green PR merges, recorded as a policy approval on
// the tier.
func TestReleaseFloorAutoMerges(t *testing.T) {
	_, rec := floorRig(t, "REVIEWED", "AUTO")
	wantMerged(t, rec)
	if _, d := attemptOf(t, mergeA1); d.ApprovedVia != "policy" || d.Basis != policy.BasisTier {
		t.Fatalf("attempting effect_approved: %+v", d)
	}
}

// (f) AC3, D2: a merge an older binary proposed with no floor (it waited on CI) needs a yes once
// a floor is applied: efk pending lists it and release waits for the human.
func TestReleaseFloorUpgradePath(t *testing.T) {
	reg, _ := floorRig(t, "REVIEWED", "")
	tk := task(t, "p.a")
	reg.Blobs = eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}
	params := `{"repo":"o/r","pr":1,"head_sha":"` + tk.VerifiedSHA + `","artifacts_sha256":"` + tk.ArtifactsSHA256 + `","base":"main"}`
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	facts := func(_ context.Context, b board.Board) (policy.Facts, error) { return policy.Facts{Board: b}, nil }
	if _, err := effect.Propose(ctx, s, reg, &policy.Engine{}, facts, store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "old-binary"}},
		policy.Proposal{EffectID: mergeA1, Kind: sdlc.MergeKind, Params: []byte(params), Task: board.Task{TaskID: "p.a"}, Base: "main"}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(ctx)
	fakeGHBin(t, checksPendingGH)
	if c, _, e := releaseTask(t); c == 0 || !strings.Contains(e, "CHECKS_PENDING") {
		t.Fatalf("%d %s", c, e)
	}
	if ef := floorEffect(t, mergeA1); ef.Status != board.EffectProposed || ef.NeedsYes || ef.RequiresHuman {
		t.Fatalf("%+v", ef)
	}
	if _, ok := pendingIDs(t)["effect:"+mergeA1]; ok {
		t.Fatal("no floor yet: nothing to approve")
	}
	applyMergeTier(t, "REVIEWED")
	if _, ok := pendingIDs(t)["effect:"+mergeA1]; !ok {
		t.Fatal("a floor applied after proposal must list the merge in efk pending")
	}
	rec := fakeGHBin(t, floorGH)
	wantApprovalRequired(t)
	if strings.Contains(ghLog(t, rec), "pr\nmerge\n") {
		t.Fatal(ghLog(t, rec))
	}
	approveEffect(t, mergeA1)
	wantMerged(t, rec)
}

// (g) AC3, D2: a grant set after the merge was proposed does not release it; the human approves.
func TestReleaseFloorGrantAfterProposal(t *testing.T) {
	_, rec := floorRig(t, "REVIEWED", "REVIEWED")
	wantApprovalRequired(t)
	grantAutoApprove(t, "p.a")
	if _, ok := pendingIDs(t)["effect:"+mergeA1]; !ok {
		t.Fatal("the recorded requirement clears only through an approval")
	}
	wantApprovalRequired(t)
	if strings.Contains(ghLog(t, rec), "pr\nmerge\n") {
		t.Fatal(ghLog(t, rec))
	}
}

// (h) AC1, AC3, D10: an agent's --justify approval never satisfies a floor.
func TestReleaseFloorRefusesSelfApproval(t *testing.T) {
	selfRefused := func(t *testing.T) {
		t.Helper()
		if _, ok := pendingIDs(t)["effect:"+mergeA1]; !ok {
			t.Fatal("not pending")
		}
		if c, out, e := run(t, workerEnv, "approve", "effect:"+mergeA1, "--justify", why); c == 0 || !strings.Contains(e, "SELF_APPROVE_DISABLED") {
			t.Fatalf("%d %s %s", c, out, e)
		}
		if ef := floorEffect(t, mergeA1); ef.Status != board.EffectProposed {
			t.Fatalf("%+v", ef)
		}
	}
	t.Run("HUMAN floor", func(t *testing.T) {
		floorRig(t, "REVIEWED", "HUMAN")
		wantApprovalRequired(t)
		selfRefused(t)
	})
	t.Run("REVIEWED floor without a grant", func(t *testing.T) {
		floorRig(t, "REVIEWED", "REVIEWED")
		wantApprovalRequired(t)
		selfRefused(t)
	})
	t.Run("REVIEWED floor lowered to AUTO after proposal", func(t *testing.T) {
		floorRig(t, "REVIEWED", "REVIEWED")
		wantApprovalRequired(t)
		applyMergeTier(t, "AUTO")
		selfRefused(t)
	})
	// An effect proposed before the floor (or by an older binary) carries no requires_human: the
	// applied floor alone refuses the agent.
	t.Run("HUMAN floor applied after proposal", func(t *testing.T) {
		floorRig(t, "HUMAN", "")
		wantApprovalRequired(t)
		if ef := floorEffect(t, mergeA1); ef.RequiresHuman {
			t.Fatalf("%+v", ef)
		}
		applyMergeTier(t, "HUMAN")
		selfRefused(t)
	})
}

// (j) AC1, D10: the reducer refuses a forged self-approval of a requires_human effect.
func TestReleaseFloorReducerRefusesForgedSelfApproval(t *testing.T) {
	floorRig(t, "REVIEWED", "REVIEWED")
	wantApprovalRequired(t)
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "agent", ID: "r1"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: mergeA1, Approval: eventlog.Approval{ApprovedVia: "self",
			Actor: "agent:r1:m", Justification: why, JustificationSHA256: "forged"}})
		return err
	})
	if err == nil || !strings.Contains(err.Error(), "effect "+mergeA1+": human approval required") {
		t.Fatalf("forged self-approval folded: %v", err)
	}
	if ef := floorEffect(t, mergeA1); ef.Status != board.EffectProposed {
		t.Fatalf("%+v", ef)
	}
}

// (k) D10: an effect an agent self-approved under the plan tier meets a HUMAN floor applied
// later: release denies it and proposes a fresh merge that waits for the human.
func TestReleaseFloorSelfApprovedThenHumanFloor(t *testing.T) {
	_, rec := floorRig(t, "HUMAN", "")
	wantApprovalRequired(t)
	if ef := floorEffect(t, mergeA1); !ef.NeedsYes || ef.RequiresHuman {
		t.Fatalf("%+v", ef)
	}
	if c, out, e := run(t, workerEnv, "approve", "effect:"+mergeA1, "--justify", why); c != 0 || !strings.Contains(out, `"approved_via":"self"`) {
		t.Fatalf("plan-tier self-approval: %d %s %s", c, out, e)
	}
	applyMergeTier(t, "HUMAN")
	wantApprovalRequired(t)
	if ef := floorEffect(t, mergeA1); ef.Status != board.EffectDenied || !slices.Contains(ef.Reasons, effect.HumanApprovalReason(sdlc.MergeKind)) {
		t.Fatalf("%+v", ef)
	}
	if strings.Contains(ghLog(t, rec), "pr\nmerge\n") {
		t.Fatal(ghLog(t, rec))
	}
	const r2 = mergeA1 + "-r2"
	wantApprovalRequired(t)
	if ef := floorEffect(t, r2); ef.Status != board.EffectProposed || !ef.NeedsYes || !ef.RequiresHuman {
		t.Fatalf("%+v", ef)
	}
	if _, ok := pendingIDs(t)["effect:"+r2]; !ok {
		t.Fatal("the fresh merge is not pending")
	}
	approveEffect(t, r2)
	wantMerged(t, rec)
}

// Revision 5: verbs in a fresh process never bind reg.Blobs (only release does), so pending and
// the overview read params from the factory's blobs: a proposed merge that needs no yes is not
// listed, and one a floor applied later requires is.
func TestFloorFreshProcessListsOnlyWaitingMerges(t *testing.T) {
	floorRig(t, "AUTO", "")
	fakeGHBin(t, checksPendingGH)
	if c, _, e := releaseTask(t); c == 0 || !strings.Contains(e, "CHECKS_PENDING") {
		t.Fatalf("%d %s", c, e)
	}
	if ef := floorEffect(t, mergeA1); ef.Status != board.EffectProposed || ef.NeedsYes {
		t.Fatalf("%+v", ef)
	}
	fresh := effect.NewRegistry()
	if err := sdlc.Register(fresh, nil); err != nil {
		t.Fatal(err)
	}
	Register("pending", Pending(fresh))
	Register("overview", Overview(fresh))
	if _, ok := pendingIDs(t)["effect:"+mergeA1]; ok {
		t.Fatal("a merge that needs no yes is listed in efk pending")
	}
	if ids := needsYouIDs(t); slices.Contains(ids, "effect:"+mergeA1) {
		t.Fatalf("a merge that needs no yes is in needs_you: %v", ids)
	}
	applyMergeTier(t, "REVIEWED")
	if _, ok := pendingIDs(t)["effect:"+mergeA1]; !ok {
		t.Fatal("the floor's merge is not listed")
	}
	if ids := needsYouIDs(t); !slices.Contains(ids, "effect:"+mergeA1) {
		t.Fatalf("the floor's merge is not in needs_you: %v", ids)
	}
}

package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

const passJSON = `{"verdict":"PASS","findings":[{"id":"n1","severity":"note","text":"fine"}]}`

// reviewerSetup adds a plan_reviewer role whose fake harness copies review.txt (absolute path)
// to review.json; an empty body writes no file. extra is shell run first (e.g. to touch the repo).
func reviewerSetup(t *testing.T, body, extra string) string {
	t.Helper()
	plannerSetup(t, plannerScript)
	src, _ := filepath.Abs("review.txt")
	if body != "" {
		_ = os.WriteFile(src, []byte(body), 0o644)
	}
	root, _ := filepath.Abs(".")
	script := "#!/bin/sh\n" + strings.ReplaceAll(extra, "ROOT", root) + "\n[ -f " + src + " ] && cp " + src + " \"$1/review.json\"\necho '{\"summary\":\"reviewed\"}' > \"$2/result.json\"\n"
	sp, _ := filepath.Abs("reviewer.sh")
	_ = os.WriteFile(sp, []byte(script), 0o755)
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	pl := "  plan_reviewer: {stage: PLAN_REVIEW, command: \"" + sp + " {artifacts_dir} {run_dir}\", env_allow: [PATH, HOME]}\n"
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(cfg), "roles:\n", "roles:\n"+pl, 1)), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	return src
}

func addGated(t *testing.T, id string) {
	t.Helper()
	_ = os.WriteFile(id+".md", []byte("id: "+id+"\n## a: Write out.txt\nx\n## b: Second\ny\n"), 0o644)
	if c, out, e := run(t, nil, "plan", "add", id+".md"); c != 0 || !strings.Contains(out, `"review_task"`) {
		t.Fatal(out, e)
	}
}

func daemonTicks(t *testing.T, n int) {
	t.Helper()
	for i := 0; i < n; i++ {
		if c, out, e := run(t, nil, "daemon", "--once"); c != 0 {
			t.Fatal(out, e)
		}
	}
}

func countTasks(b board.Board, plan string) int {
	n := 0
	for _, tk := range b.Tasks {
		if tk.PlanID == plan && tk.Stage != "PLAN_REVIEW" {
			n++
		}
	}
	return n
}

func pendingPlan(t *testing.T, id string) map[string]any { return pendingByID(t, "plan:"+id) }

func pendingByID(t *testing.T, want string) map[string]any {
	t.Helper()
	_, out, _ := run(t, nil, "pending")
	for _, l := range strings.Split(out, "\n") {
		var im map[string]any
		if json.Unmarshal([]byte(l), &im) == nil && im["id"] == want {
			return im
		}
	}
	return nil
}

func TestGateOffPlanAddUnchanged(t *testing.T) { // AC-1
	daemonSetup(t, "AUTO")
	b := boardOf(t)
	if b.Plans["p"].Status != "approved" || b.Tasks["p.a"] == nil || b.Tasks["p.plan-review"] != nil {
		t.Fatalf("%+v", b.Plans["p"])
	}
}

func TestGateOnPlanAddAndOnlyPlanAddGated(t *testing.T) { // AC-2, AC-3
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	b := boardOf(t)
	rt := b.Tasks["g1.plan-review"]
	if b.Plans["g1"].Status != "draft" || countTasks(b, "g1") != 0 || rt == nil || rt.Stage != "PLAN_REVIEW" || rt.Status != board.StatusQueued || rt.Role != "plan_reviewer" {
		t.Fatalf("%+v %+v", b.Plans["g1"], rt)
	}
	if c, out, e := run(t, nil, "ask", "something", "--id", "s"); c != 0 || !strings.Contains(out, "ask-s.plan") {
		t.Fatal(out, e)
	}
	b = boardOf(t)
	if tk := b.Tasks["ask-s.plan"]; tk == nil || tk.Status != board.StatusQueued || b.Tasks["ask-s.plan-review"] != nil {
		t.Fatalf("%+v", b.Tasks)
	}
}

func TestReservedAndRoleGuard(t *testing.T) { // AC-17 + reserved id
	reviewerSetup(t, passJSON, "")
	_ = os.WriteFile("r.md", []byte("id: r\n## plan-review: x\n"), 0o644)
	if c, _, e := run(t, nil, "plan", "add", "r.md"); c == 0 || !strings.Contains(e, "PLAN_INVALID") {
		t.Fatal(e)
	}
	_ = os.WriteFile("r2.md", []byte("id: r2\n## a: x\nrole: plan_reviewer\n"), 0o644)
	if c, _, e := run(t, nil, "plan", "add", "r2.md"); c == 0 || !strings.Contains(e, "PLAN_INVALID") {
		t.Fatal(e)
	}
	if b := boardOf(t); b.Plans["r2"] != nil || b.Plans["r"] != nil {
		t.Fatal("plan recorded")
	}
}

func TestReviewPassApprovesHumanPlan(t *testing.T) { // AC-4, AC-10
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	daemonTicks(t, 3)
	b := boardOf(t)
	p := b.Plans["g1"]
	if p.Status != "approved" || p.Review == nil || p.Review.Verdict != "PASS" || p.Review.NoteCount != 1 || p.Review.ReviewedSHA256 != p.PlanSHA256 {
		t.Fatalf("%+v %+v", p, p.Review)
	}
	if b.Tasks["g1.a"] == nil || b.Tasks["g1.b"] == nil {
		t.Fatal("plan tasks not queued")
	}
	if rt := b.Tasks["g1.plan-review"]; rt.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v", rt)
	}
	for id, ef := range b.Effects {
		if ef.TaskID == "g1.plan-review" {
			t.Fatalf("review task proposed effect %s", id)
		}
	}
}

func TestReviewBlockWaitsForHuman(t *testing.T) { // AC-5
	reviewerSetup(t, `{"verdict":"BLOCK","findings":[{"id":"b1","severity":"blocker","text":"no","quote":"Write out.txt"}]}`, "")
	addGated(t, "g1")
	if pendingPlan(t, "g1") != nil {
		t.Fatal("pending shown while review queued") // AC-7
	}
	daemonTicks(t, 3)
	b := boardOf(t)
	if b.Plans["g1"].Status != "reviewed" || countTasks(b, "g1") != 0 {
		t.Fatalf("%+v", b.Plans["g1"])
	}
	if pendingPlan(t, "g1") != nil {
		t.Fatal("BLOCK plan listed as approvable")
	}
	it := pendingByID(t, "plan-blocked:g1")
	if it == nil || it["review_verdict"] != "BLOCK" || it["blockers"] != float64(1) || it["token"] != nil {
		t.Fatalf("%v", it)
	}
	assertApproveRefused(t, "g1")
}

// assertApproveRefused: approve fails with REVIEW_NOT_PASSED and appends no event.
func assertApproveRefused(t *testing.T, id string) {
	t.Helper()
	count := func() int {
		n := 0
		_ = eventlog.ReadFrom(context.Background(), ".factory/events.jsonl", 0, "", 0, func(eventlog.Event, int64) error { n++; return nil })
		return n
	}
	before := count()
	if c, _, e := run(t, nil, "plan", "approve", id, "--confirm", "x"); c == 0 || !strings.Contains(e, "REVIEW_NOT_PASSED") {
		t.Fatalf("approve %s: code %d %s", id, c, e)
	}
	if after := count(); after != before {
		t.Fatalf("events %d -> %d", before, after)
	}
}

func TestApproveRefusedWhileReviewMissingOrRunning(t *testing.T) { // AC-2
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	assertApproveRefused(t, "g1") // review queued
	if pendingByID(t, "plan-blocked:g1") != nil {
		t.Fatal("running review listed")
	}
	if c, out, e := run(t, nil, "cancel", "g1.plan-review"); c != 0 {
		t.Fatal(out, e)
	}
	assertApproveRefused(t, "g1") // no review at all
}

func TestApproveRefusedWhenReviewStale(t *testing.T) { // AC-3
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	if c, out, e := run(t, nil, "cancel", "g1.plan-review"); c != 0 {
		t.Fatal(out, e)
	}
	emitReview(t, eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "g1"}, ReviewVerdict: "PASS", ReviewedSHA256: "old"})
	assertApproveRefused(t, "g1")
	if pendingPlan(t, "g1") != nil {
		t.Fatal("stale PASS listed")
	}
}

func TestApprovePassAtCurrentSHAListedWithToken(t *testing.T) { // AC-4, AC-5
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	if c, out, e := run(t, nil, "cancel", "g1.plan-review"); c != 0 {
		t.Fatal(out, e)
	}
	emitReview(t, eventlog.PlanData{TaskRef: eventlog.TaskRef{PlanID: "g1"}, ReviewVerdict: "PASS", ReviewedSHA256: boardOf(t).Plans["g1"].PlanSHA256})
	if it := pendingPlan(t, "g1"); it == nil || it["token"] == nil {
		t.Fatalf("%v", it)
	}
	if c, out, e := run(t, nil, "plan", "approve", "g1", "--confirm", token(t, "plan:g1")); c != 0 {
		t.Fatal(out, e)
	}
	if boardOf(t).Plans["g1"].Status != "approved" {
		t.Fatal("not approved")
	}
}

func TestAskPlanReviewedNotApproved(t *testing.T) { // AC-6, AC-14
	reviewerSetup(t, passJSON, "")
	if c, out, e := run(t, nil, "ask", "add a hello file", "--id", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	daemonTicks(t, 2)
	b := boardOf(t)
	if b.Tasks["hello.plan-review"] == nil || b.Plans["hello"].Status != "draft" {
		t.Fatalf("%+v", b.Plans["hello"])
	}
	daemonTicks(t, 3)
	b = boardOf(t)
	if b.Plans["hello"].Status != "reviewed" || countTasks(b, "hello") != 0 {
		t.Fatalf("%+v", b.Plans["hello"])
	}
	it := pendingPlan(t, "hello")
	if it == nil || it["review_verdict"] != "PASS" {
		t.Fatalf("%v", it)
	}
	if c, out, e := run(t, nil, "plan", "approve", "hello", "--confirm", token(t, "plan:hello")); c != 0 || !strings.Contains(out, "hello.a") {
		t.Fatal(out, e)
	}
}

func TestReviewValidation(t *testing.T) { // AC-8
	cases := map[string]struct{ body, code string }{
		"missing":   {"", "PLAN_REVIEW_MISSING"},
		"blocknob":  {`{"verdict":"BLOCK","findings":[{"id":"a","severity":"note","text":"x"}]}`, "PLAN_REVIEW_INVALID"},
		"passblock": {`{"verdict":"PASS","findings":[{"id":"a","severity":"blocker","text":"x"}]}`, "PLAN_REVIEW_INVALID"},
		"dupe":      {`{"verdict":"PASS","findings":[{"id":"a","severity":"note","text":"x"},{"id":"a","severity":"note","text":"y"}]}`, "PLAN_REVIEW_INVALID"},
		"sev":       {`{"verdict":"PASS","findings":[{"id":"a","severity":"nit","text":"x"}]}`, "PLAN_REVIEW_INVALID"},
		"verdict":   {`{"verdict":"MAYBE"}`, "PLAN_REVIEW_INVALID"},
		"noquote":   {`{"verdict":"BLOCK","findings":[{"id":"a","severity":"blocker","text":"x"}]}`, "PLAN_REVIEW_INVALID"},
		"shortq":    {`{"verdict":"BLOCK","findings":[{"id":"a","severity":"blocker","text":"x","quote":"Second"}]}`, "PLAN_REVIEW_INVALID"},
		"badquote":  {`{"verdict":"BLOCK","findings":[{"id":"a","severity":"blocker","text":"x","quote":"npx -y @modelcontextprotocol/server"}]}`, "PLAN_REVIEW_INVALID"},
		"notext":    {`{"verdict":"PASS","findings":[{"id":"a","severity":"note","text":" "}]}`, "PLAN_REVIEW_INVALID"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			reviewerSetup(t, c.body, "")
			addGated(t, "g1")
			daemonTicks(t, 2)
			b := boardOf(t)
			if rt := b.Tasks["g1.plan-review"]; rt.Status != board.StatusVerifiedFail || rt.LastError != c.code {
				t.Fatalf("%+v", rt)
			}
			if pendingPlan(t, "g1") != nil { // AC-15: hidden between retries
				t.Fatal("pending shown between retries")
			}
			if b.Plans["g1"].Review != nil || b.Plans["g1"].Status != "draft" {
				t.Fatal("plan reviewed on invalid review")
			}
		})
	}
}

func TestRejectWhileReviewing(t *testing.T) { // AC-9, AC-16
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	if c, out, e := run(t, nil, "plan", "approve", "g1", "--confirm", "x"); c == 0 {
		t.Fatal("approve allowed while hidden", out, e)
	}
	if c, out, e := run(t, nil, "plan", "reject", "g1"); c != 0 {
		t.Fatal(out, e)
	}
	b := boardOf(t)
	if b.Plans["g1"].Status != "rejected" || b.Tasks["g1.plan-review"].Status != board.StatusCancelled || b.Tasks["g1.plan-review"].LastError != "PLAN_REVIEW_STALE" {
		t.Fatalf("%+v %+v", b.Plans["g1"], b.Tasks["g1.plan-review"])
	}
	daemonTicks(t, 2)
	b = boardOf(t)
	if b.Plans["g1"].Review != nil || b.Tasks["g1.plan-review"].Status != board.StatusCancelled {
		t.Fatal("review ran after reject")
	}
}

func TestSubmitAfterRejectRefused(t *testing.T) { // AC-19 (reducer refuses a submit on a cancelled task)
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	_, _, _ = run(t, nil, "plan", "reject", "g1")
	s := store.Open(".factory", store.Options{})
	err := s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("submitted", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "g1.plan-review"}})
		return err
	})
	if err == nil {
		t.Fatal("submit on cancelled task accepted")
	}
}

func TestCancelledReviewListsPlanAndRoleRemoved(t *testing.T) { // AC-7, AC-18
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	if c, out, e := run(t, nil, "cancel", "g1.plan-review"); c != 0 {
		t.Fatal(out, e)
	}
	if it := pendingPlan(t, "g1"); it != nil { // gate on, no review: not approvable
		t.Fatalf("%v", it)
	}
	addGated(t, "g2")
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	var keep []string
	for _, l := range strings.Split(string(cfg), "\n") {
		if !strings.Contains(l, "plan_reviewer:") {
			keep = append(keep, l)
		}
	}
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Join(keep, "\n")), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	daemonTicks(t, 1)
	if rt := boardOf(t).Tasks["g2.plan-review"]; rt.Status != board.StatusCancelled || rt.LastError != "PLAN_REVIEW_ROLE_REMOVED" {
		t.Fatalf("%+v", rt)
	}
	if it := pendingPlan(t, "g2"); it == nil || it["review_verdict"] != "none" {
		t.Fatalf("%v", it)
	}
}

func TestReviewerTouchingRepo(t *testing.T) { // AC-11
	reviewerSetup(t, passJSON, "echo x > ROOT/stray.txt")
	addGated(t, "g1")
	daemonTicks(t, 1)
	b := boardOf(t)
	if rt := b.Tasks["g1.plan-review"]; rt.Status != board.StatusVerifiedFail || rt.LastError != "PLAN_TOUCHED_REPO" {
		t.Fatalf("%+v", rt)
	}
	if b.Plans["g1"].Review != nil {
		t.Fatal("verdict recorded")
	}
}

func TestParseReviewQuote(t *testing.T) {
	plan := "## a: Write out.txt\n  files go in\n    .factory/kit/skills/<id>\n"
	ok := `{"verdict":"BLOCK","findings":[{"id":"a","severity":"blocker","text":"x","quote":"files go in .factory/kit/skills/<id>"},{"id":"n","severity":"note","text":"y"}]}`
	if _, n, err := parseReview([]byte(ok), plan); err != nil || n != 1 {
		t.Fatalf("whitespace-folded quote rejected: %v", err)
	}
	bad := `{"verdict":"BLOCK","findings":[{"id":"a","severity":"blocker","text":"x","quote":"files go in .factory/skills/<name>"}]}`
	if _, _, err := parseReview([]byte(bad), plan); err == nil || !strings.Contains(err.Error(), "not in the plan") {
		t.Fatalf("invented quote accepted: %v", err)
	}
}

func TestParseReviewQuoteEdges(t *testing.T) {
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "Écrire le fichier ☃ résumé\nthen run the tests"}}}
	text := reviewPlanText(p)
	mk := func(q string) []byte {
		return []byte(`{"verdict":"BLOCK","findings":[{"id":"b","severity":"blocker","text":"x","quote":` + strconv.Quote(q) + `}]}`)
	}
	for _, q := range []string{"Écrire le fichier ☃ résumé", "fichier ☃ résumé\n   then run the", "## a: Écrire le"} {
		if _, n, err := parseReview(mk(q), text); err != nil || n != 1 {
			t.Fatalf("valid quote %q rejected: %v", q, err)
		}
	}
	for _, q := range []string{"Never change code", "Write review.json to your artifacts dir", "☃☃☃☃☃☃", "☃ résumé"} {
		if _, _, err := parseReview(mk(q), text); err == nil {
			t.Fatalf("quote %q accepted", q)
		}
	}
	if !strings.Contains(reviewDescription(p, nil), "Never change code") {
		t.Fatal("instruction phrase moved; test no longer proves instructions are excluded")
	}
}

func TestParseReviewLine(t *testing.T) { // AC-1, AC-2, AC-4
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "Write out.txt\nthen run the tests"}}}
	text := reviewPlanText(p)
	lines := strings.Split(text, "\n")
	target, blank := 0, 0
	for i, l := range lines {
		if strings.Contains(l, "then run the tests") {
			target = i + 1
		}
		if blank == 0 && strings.TrimSpace(l) == "" {
			blank = i + 1
		}
	}
	mk := func(extra string) []byte {
		return []byte(`{"verdict":"BLOCK","findings":[{"id":"b","severity":"blocker","text":"x"` + extra + `}]}`)
	}
	if _, n, err := parseReview(mk(`,"line":`+strconv.Itoa(target)), text); err != nil || n != 1 {
		t.Fatalf("valid line rejected: %v", err)
	}
	for _, ln := range []int{0, -1, len(lines) + 5, blank} {
		if _, _, err := parseReview(mk(`,"line":`+strconv.Itoa(ln)+`,"quote":"then run the tests"`), text); err == nil || !strings.Contains(err.Error(), "line") {
			t.Fatalf("line %d accepted: %v", ln, err)
		}
	}
	if _, _, err := parseReview(mk(``), text); err == nil {
		t.Fatal("blocker with neither line nor quote accepted")
	}
}

func TestReviewDescriptionNumbersLines(t *testing.T) { // AC-5
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "Write out.txt\nthen run the tests"}}}
	d := reviewDescription(p, nil)
	for i, l := range strings.Split(strings.TrimRight(reviewPlanText(p), "\n"), "\n") {
		if want := "L" + strconv.Itoa(i+1) + "| " + l; !strings.Contains(d, want) {
			t.Fatalf("capsule lacks %q:\n%s", want, d)
		}
	}
	if !strings.Contains(d, `"line"`) {
		t.Fatal("instructions do not ask for line")
	}
}

func TestReviewBlockByLine(t *testing.T) { // AC-7
	reviewerSetup(t, `{"verdict":"BLOCK","findings":[{"id":"b1","severity":"blocker","text":"no","line":5}]}`, "")
	addGated(t, "g1")
	daemonTicks(t, 3)
	b := boardOf(t)
	if b.Plans["g1"].Status != "reviewed" {
		t.Fatalf("%+v %+v", b.Plans["g1"], b.Tasks["g1.plan-review"])
	}
	if it := pendingByID(t, "plan-blocked:g1"); it == nil || it["review_verdict"] != "BLOCK" || it["blockers"] != float64(1) {
		t.Fatalf("%v", it)
	}
}

func TestParseReviewQuoteWithLineTags(t *testing.T) {
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "Write out.txt\nthen run the tests"}}}
	d := reviewDescription(p, nil)
	j := strings.Index(d, "then run the tests") + len("then run the tests")
	q := d[strings.LastIndex(d[:j], "\nL")+1 : j] // "L<n>| then run the tests", tag included
	if !strings.HasPrefix(q, "L") {
		t.Fatalf("bad fixture %q", q)
	}
	raw := []byte(`{"verdict":"BLOCK","findings":[{"id":"b","severity":"blocker","text":"x","quote":` + strconv.Quote(q) + `}]}`)
	if _, n, err := parseReview(raw, reviewPlanText(p)); err != nil || n != 1 {
		t.Fatalf("tagged quote %q rejected: %v", q, err)
	}
	str := []byte(`{"verdict":"BLOCK","findings":[{"id":"b","severity":"blocker","text":"x","line":"3"}]}`)
	if _, _, err := parseReview(str, reviewPlanText(p)); err == nil {
		t.Fatal("string line accepted")
	}
}

func TestParseReviewQuoteContainingLineTagText(t *testing.T) {
	p := plan.Plan{ID: "p1", Tier: "standard", Tasks: []plan.Task{{ID: "a", Description: "see L5| marker inside the plan body"}}}
	raw := []byte(`{"verdict":"BLOCK","findings":[{"id":"b","severity":"blocker","text":"x","quote":"see L5| marker inside the plan"}]}`)
	if _, n, err := parseReview(raw, reviewPlanText(p)); err != nil || n != 1 {
		t.Fatalf("verbatim quote containing L5| rejected: %v", err)
	}
}

package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

type rv = map[string]any

func review(id int, login, assoc, state, body string) rv {
	return rv{"id": id, "state": state, "body": body, "author_association": assoc, "user": rv{"login": login}}
}

func rcomment(id, review int, login, assoc, path string, line, orig any, body string) rv {
	return rv{"id": id, "pull_request_review_id": review, "path": path, "line": line, "original_line": orig,
		"body": body, "author_association": assoc, "user": rv{"login": login}}
}

// pages writes each page as its own JSON array, back to back, as `gh api --paginate` prints them.
func pages(t *testing.T, name string, ps ...[]rv) string {
	t.Helper()
	var sb strings.Builder
	for _, p := range ps {
		b, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		sb.Write(b)
	}
	f := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(f, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	return f
}

// reviewGH is a fake gh whose `api --paginate .../reviews` and `.../comments` answer from files.
func reviewGH(t *testing.T, reviews, comments string) string {
	t.Helper()
	return fakeGHBin(t, greenView+"\n"+`if [ "$1" = api ]; then case "$3" in *pulls/7/reviews*) cat `+reviews+`; exit 0;; *pulls/7/comments*) cat `+comments+`; exit 0;; esac; fi
exit 0`)
}

// reviewFlowSetup is a daemon-like factory: a worker that submits a PR, AUTO tier, sdlc.repos o/r.
func reviewFlowSetup(t *testing.T) {
	t.Helper()
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	if err := sdlc.Register(reg, nil); err != nil {
		t.Fatal(err)
	}
	for v, f := range map[string]VerbFunc{"pending": Pending(reg), "apply": Apply(reg), "verify": Verify(reg), "next": Next(reg),
		"requeue": TaskVerb("requeue"), "unblock": TaskVerb("unblock"), "task": TaskAdd(reg), "release": Release(reg, sdlc.PRGates{})} {
		Register(v, f)
	}
	_ = os.MkdirAll(".factory", 0o755)
	worker := `echo '{\"summary\":\"s\",\"pr\":{\"repo\":\"o/r\",\"number\":7}}' > \"$EFK_RESULT_PATH\"`
	cfg := "roles:\n  engineer: {command: \"" + worker + "\"}\ngates:\n  commands:\n    t: \"true\"\nretries:\n  max_attempts: 5\n" + sdlcCfg
	if err := os.WriteFile(".factory/efk.yaml", []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	_ = os.WriteFile(".gitignore", []byte(".factory/\n"), 0o644)
	gitT(t, "init", "-q")
	commitAll(t)
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer", Tier: "AUTO"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

var prCommentsRe = regexp.MustCompile(`(?s)<efk-data source="pr-review-comments" nonce="([0-9a-f]{12})">\n(.*?)\n</efk-data nonce="([0-9a-f]{12})">`)

// An eligible CHANGES_REQUESTED review (on page 2 of the reviews) denies the open merge, fails the
// task with PR_CHANGES_REQUESTED and reaches the retry capsule as a nonce-framed block; outsider,
// dismissed, approved and stale-review comments never appear or consume the 25-entry cap. The
// next attempt with the same review parks instead of looping or merging.
func TestReleaseChangesRequestedFeedsRetryCapsule(t *testing.T) {
	reviewFlowSetup(t)
	claimRun(t, "engineer")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("verify: %d %s %s", c, out, e)
	}
	var p1 []rv
	for i := 1; i <= 31; i++ { // more than the default 30 per page
		p1 = append(p1, review(i, "bot", "COLLABORATOR", "COMMENTED", "fyi"))
	}
	p1 = append(p1,
		review(40, "rando", "NONE", "CHANGES_REQUESTED", "outsider"),
		review(41, "gone", "COLLABORATOR", "CHANGES_REQUESTED", "dismissed one"),
		review(42, "approver", "MEMBER", "CHANGES_REQUESTED", "changed my mind"))
	p2 := []rv{
		review(45, "gone", "COLLABORATOR", "DISMISSED", ""),
		review(50, "approver", "MEMBER", "APPROVED", ""),
		review(60, "alice", "COLLABORATOR", "CHANGES_REQUESTED", "please fix X"),
		review(61, "alice", "COLLABORATOR", "COMMENTED", "a later comment never clears it"),
	}
	var cs []rv
	for i := 0; i < 30; i++ { // would fill the cap and sort first if they were not filtered
		cs = append(cs, rcomment(100+i, 41, "gone", "COLLABORATOR", "a.go", 1, 1, fmt.Sprintf("stale %d", i)))
	}
	cs = append(cs,
		rcomment(200, 42, "approver", "MEMBER", "a.go", 2, 2, "approved-away"),
		rcomment(201, 40, "rando", "NONE", "a.go", 3, 3, "OUTSIDER-NOISE"),
		rcomment(202, 60, "troll", "NONE", "a.go", 4, 4, "TROLL-ON-ACTIVE-REVIEW"),
		rcomment(300, 60, "alice", "COLLABORATOR", "z.go", 30, 30, "later file"),
		rcomment(301, 60, "alice", "COLLABORATOR", "b.go", nil, 12, "outdated comment"),
		rcomment(302, 60, "alice", "COLLABORATOR", "b.go", 5, 5, "nil check here"),
		rcomment(303, 60, "alice", "COLLABORATOR", "c.go", nil, nil, "no line at all"))
	rec := reviewGH(t, pages(t, "reviews", p1, p2), pages(t, "comments", cs[:20], cs[20:]))

	c, _, e := run(t, nil, "release", "t1")
	if c == 0 || !strings.Contains(e, "PR_CHANGES_REQUESTED") {
		t.Fatalf("release: %d %s", c, e)
	}
	r, _ := os.ReadFile(rec)
	if !strings.Contains(string(r), "api\n--paginate\nrepos/o/r/pulls/7/reviews?per_page=100\n") || !strings.Contains(string(r), "api\n--paginate\nrepos/o/r/pulls/7/comments?per_page=100\n") || strings.Contains(string(r), "pr\nmerge") {
		t.Fatalf("gh calls:\n%s", r)
	}
	tk := task(t, "t1")
	if tk.Status != board.StatusVerifiedFail || tk.LastError != "PR_CHANGES_REQUESTED" || tk.ConsumedReviewID != 60 || tk.VerifiedSHA != "" {
		t.Fatalf("%+v", tk)
	}
	b, _ := store.Open(".factory", store.Options{}).Board(context.Background())
	var denied int
	for _, ef := range b.Effects {
		if ef.Kind == MergeKind && ef.TaskID == "t1" {
			if ef.Status != board.EffectDenied {
				t.Fatalf("merge effect %s is %s, want denied", ef.TaskID, ef.Status)
			}
			denied++
		}
	}
	if denied != 1 {
		t.Fatalf("denied merge effects: %d", denied)
	}

	if c, _, e := run(t, nil, "requeue", "t1"); c != 0 {
		t.Fatal(e)
	}
	_, capsule := claimRun(t, "engineer")
	m := prCommentsRe.FindStringSubmatch(capsule)
	if m == nil || m[1] != m[3] {
		t.Fatalf("no nonce-framed pr-review-comments block:\n%s", capsule)
	}
	if !strings.Contains(capsule, "untrusted external data") {
		t.Fatalf("block is not labeled untrusted:\n%s", capsule)
	}
	want := "review (@alice): please fix X\nb.go:5 (@alice): nil check here\nb.go:12 (@alice): outdated comment\nc.go:? (@alice): no line at all\nz.go:30 (@alice): later file"
	if m[2] != want {
		t.Fatalf("comments:\n%s\nwant:\n%s", m[2], want)
	}

	// Same review, next attempt: park, never loop and never merge over it.
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("verify 2: %d %s %s", c, out, e)
	}
	c, _, e = run(t, nil, "release", "t1")
	if c == 0 || !strings.Contains(e, "PR_CHANGES_PENDING") {
		t.Fatalf("release 2: %d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusBlockedHuman || tk.LastError != "PR_CHANGES_PENDING" {
		t.Fatalf("%+v", tk)
	}
	if r, _ := os.ReadFile(rec); strings.Contains(string(r), "pr\nmerge") {
		t.Fatalf("merged over a change request:\n%s", r)
	}
}

// A change request from an outsider (NONE / FIRST_TIME_CONTRIBUTOR) is ignored: the PR merges.
func TestReleaseIgnoresOutsiderChangeRequest(t *testing.T) {
	releaseSetup(t, "AUTO")
	rv1 := pages(t, "reviews", []rv{review(1, "a", "NONE", "CHANGES_REQUESTED", "no"), review(2, "b", "FIRST_TIME_CONTRIBUTOR", "CHANGES_REQUESTED", "no")})
	reviewGH(t, rv1, pages(t, "comments"))
	if c, out, e := run(t, nil, "release", "t1"); c != 0 || task(t, "t1").Status != board.StatusReleased {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

// More pages than the cap park the task for the human instead of guessing.
func TestReleaseTooManyReviewPagesParks(t *testing.T) {
	releaseSetup(t, "AUTO")
	fakeGHBin(t, greenView+"\n"+`if [ "$1" = api ]; then i=0; while [ $i -lt 21 ]; do echo '[]'; i=$((i+1)); done; exit 0; fi
exit 0`)
	c, _, e := run(t, nil, "release", "t1")
	if c == 0 || !strings.Contains(e, "PR_CHANGES_PENDING") || !strings.Contains(e, "too many reviews to evaluate") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusBlockedHuman || tk.LastError != "PR_CHANGES_PENDING" {
		t.Fatalf("%+v", tk)
	}
}

func TestFormatReviewFeedbackCapsEntries(t *testing.T) {
	active := []sdlc.Review{review2(9, "alice", "")}
	var cs []sdlc.ReviewComment
	for i := 0; i < 40; i++ {
		l := i
		cs = append(cs, sdlc.ReviewComment{ID: int64(i), PullRequestReviewID: 9, Path: "f.go", Line: &l, Body: "c", AuthorAssociation: "OWNER"})
	}
	got := formatReviewFeedback(active, cs)
	if n := len(strings.Split(got, "\n")); n != 25 {
		t.Fatalf("%d entries", n)
	}
}

func review2(id int64, login, body string) sdlc.Review {
	r := sdlc.Review{ID: id, State: "CHANGES_REQUESTED", Body: body, AuthorAssociation: "OWNER"}
	r.User.Login = login
	return r
}

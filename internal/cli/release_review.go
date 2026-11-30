package cli

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

const (
	maxFeedbackEntries = 25
	maxFeedbackBytes   = 16 << 10
)

// eligibleReviewer: only repo owners, members and collaborators can hold a change request that
// EFK acts on; an outsider on a public repo cannot stall or steer a task.
func eligibleReviewer(assoc string) bool {
	return assoc == "OWNER" || assoc == "MEMBER" || assoc == "COLLABORATOR"
}

// activeChangeRequests are the CHANGES_REQUESTED reviews that are still each eligible reviewer's
// latest decisive review (APPROVED, CHANGES_REQUESTED or DISMISSED, by review id order;
// COMMENTED never changes a reviewer's state), sorted by id.
func activeChangeRequests(reviews []sdlc.Review) []sdlc.Review {
	latest := map[string]sdlc.Review{}
	for _, r := range reviews {
		if !eligibleReviewer(r.AuthorAssociation) {
			continue
		}
		switch r.State {
		case "APPROVED", "CHANGES_REQUESTED", "DISMISSED":
		default:
			continue
		}
		if cur, ok := latest[r.User.Login]; !ok || r.ID > cur.ID {
			latest[r.User.Login] = r
		}
	}
	var active []sdlc.Review
	for _, r := range latest {
		if r.State == "CHANGES_REQUESTED" {
			active = append(active, r)
		}
	}
	sort.Slice(active, func(i, j int) bool { return active[i].ID < active[j].ID })
	return active
}

// commentLine is the line a comment is shown at: line, else original_line (outdated), else "?".
func commentLine(c sdlc.ReviewComment) (int, string) {
	switch {
	case c.Line != nil:
		return *c.Line, fmt.Sprint(*c.Line)
	case c.OriginalLine != nil:
		return *c.OriginalLine, fmt.Sprint(*c.OriginalLine)
	}
	return 1<<31 - 1, "?"
}

// formatReviewFeedback renders up to maxFeedbackEntries entries: each active review's non-empty
// summary, then the line comments that belong to an active review and come from an eligible
// author, ordered by path, line, id. Everything else is dropped before the cap applies.
func formatReviewFeedback(active []sdlc.Review, comments []sdlc.ReviewComment) string {
	ids := map[int64]bool{}
	var entries []string
	for _, r := range active {
		ids[r.ID] = true
		if body := strings.TrimSpace(r.Body); body != "" {
			entries = append(entries, fmt.Sprintf("review (@%s): %s", r.User.Login, body))
		}
	}
	var keep []sdlc.ReviewComment
	for _, c := range comments {
		if ids[c.PullRequestReviewID] && eligibleReviewer(c.AuthorAssociation) {
			keep = append(keep, c)
		}
	}
	sort.SliceStable(keep, func(i, j int) bool {
		li, _ := commentLine(keep[i])
		lj, _ := commentLine(keep[j])
		if keep[i].Path != keep[j].Path {
			return keep[i].Path < keep[j].Path
		}
		if li != lj {
			return li < lj
		}
		return keep[i].ID < keep[j].ID
	})
	for _, c := range keep {
		_, l := commentLine(c)
		entries = append(entries, fmt.Sprintf("%s:%s (@%s): %s", c.Path, l, c.User.Login, strings.TrimSpace(c.Body)))
	}
	if len(entries) > maxFeedbackEntries {
		entries = entries[:maxFeedbackEntries]
	}
	return worker.SanitizeOutput(strings.Join(entries, "\n"), 0, maxFeedbackBytes)
}

// reviewGate runs before CHECKS_PENDING and the merge, so AUTO can never merge over an active
// change request. It returns nil when no eligible change request blocks the merge; otherwise it
// records the outcome (retry with the comments, or park) and returns the matching error.
func (e *cfgEnv) reviewGate(ctx context.Context, s store.Store, m store.Meta, t *board.Task, repo string, pr int, effectID string, maxAttempts int) error {
	ref := eventlog.TaskRef{TaskID: t.TaskID, RunID: t.RunID, PlanID: t.PlanID, Role: t.Role}
	park := func(msg string) error {
		msg = fmt.Sprintf("%s: %s", effectID, msg)
		if err := s.Mutate(ctx, m, func(tx *store.Tx) error {
			_, err := tx.Emit("blocked_human", eventlog.RunData{TaskRef: ref, ErrorCode: board.PRChangesPending, Message: msg})
			return err
		}); err != nil {
			return err
		}
		return efkerr.New(board.PRChangesPending, msg)
	}
	reviews, truncated, err := sdlc.PRReviews(ctx, repo, pr)
	if err != nil {
		return err
	}
	if truncated {
		return park(fmt.Sprintf("PR #%d: too many reviews to evaluate (more than %d pages)", pr, sdlc.MaxAPIPages))
	}
	active := activeChangeRequests(reviews)
	if len(active) == 0 {
		return nil
	}
	maxID := active[len(active)-1].ID
	if maxID <= t.ConsumedReviewID {
		return park(fmt.Sprintf("PR #%d still has change request review %d, which an earlier attempt already received; ask the reviewer to approve or dismiss it", pr, maxID))
	}
	comments, _, err := sdlc.PRReviewComments(ctx, repo, pr)
	if err != nil {
		return err
	}
	text := formatReviewFeedback(active, comments)
	sha, err := e.blobs().Put([]byte(text))
	if err != nil {
		return err
	}
	who := make([]string, 0, len(active))
	for _, r := range active {
		who = append(who, "@"+r.User.Login)
	}
	msg := fmt.Sprintf("%s: PR #%d has changes requested by %s (review %d)", effectID, pr, strings.Join(who, ", "), maxID)
	err = s.Mutate(ctx, m, func(tx *store.Tx) error {
		if _, err := tx.Emit("verified_fail", eventlog.RunData{TaskRef: ref, ErrorCode: board.PRChangesRequested, Message: msg,
			MaxAttempts: maxAttempts, FeedbackSHA256: sha, ReviewID: maxID}); err != nil {
			return err
		}
		var open []string
		for eid, ef := range tx.Board.Effects {
			if ef.Kind == MergeKind && ef.TaskID == t.TaskID && (ef.Status == board.EffectProposed || (ef.Status == board.EffectApproved && !ef.Attempting)) {
				open = append(open, eid)
			}
		}
		sort.Strings(open)
		for _, eid := range open {
			if _, err := tx.Emit("effect_denied", eventlog.EffectData{EffectID: eid, Reasons: []string{"changes requested on PR #" + fmt.Sprint(pr)}}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	return efkerr.New(board.PRChangesRequested, msg)
}

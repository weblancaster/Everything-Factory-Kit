package sdlc

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// MaxAPIPages bounds how many pages of a paginated `gh api` listing are read.
const MaxAPIPages = 20

// Review is one entry of GET /repos/{repo}/pulls/{pr}/reviews.
type Review struct {
	ID                int64  `json:"id"`
	State             string `json:"state"`
	Body              string `json:"body"`
	AuthorAssociation string `json:"author_association"`
	User              struct {
		Login string `json:"login"`
	} `json:"user"`
}

// ReviewComment is one entry of GET /repos/{repo}/pulls/{pr}/comments. Line is null for an
// outdated comment; OriginalLine then names the line it was written against.
type ReviewComment struct {
	ID                  int64  `json:"id"`
	PullRequestReviewID int64  `json:"pull_request_review_id"`
	Path                string `json:"path"`
	Line                *int   `json:"line"`
	OriginalLine        *int   `json:"original_line"`
	Body                string `json:"body"`
	AuthorAssociation   string `json:"author_association"`
	User                struct {
		Login string `json:"login"`
	} `json:"user"`
}

// PRReviews lists the reviews of repo#pr. truncated is true when more than MaxAPIPages pages
// exist; the caller must not guess from a partial list.
func PRReviews(ctx context.Context, repo string, pr int) (reviews []Review, truncated bool, err error) {
	return apiPages[Review](ctx, fmt.Sprintf("repos/%s/pulls/%d/reviews?per_page=100", repo, pr))
}

// PRReviewComments lists the line comments of repo#pr, with the same page cap as PRReviews.
func PRReviewComments(ctx context.Context, repo string, pr int) (comments []ReviewComment, truncated bool, err error) {
	return apiPages[ReviewComment](ctx, fmt.Sprintf("repos/%s/pulls/%d/comments?per_page=100", repo, pr))
}

// apiPages runs `gh api --paginate endpoint`, which prints one JSON array per page back to back,
// and decodes them in a loop (never one Unmarshal).
func apiPages[T any](ctx context.Context, endpoint string) ([]T, bool, error) {
	out, stderr, code, err := gh(ctx, "api", "--paginate", endpoint)
	if err != nil {
		return nil, false, err
	}
	if code != 0 {
		msg := strings.TrimSpace(stderr)
		if len(msg) > 200 {
			msg = msg[:200]
		}
		return nil, false, fmt.Errorf("gh api %s exit %d: %s", strings.SplitN(endpoint, "?", 2)[0], code, msg)
	}
	dec := json.NewDecoder(bytes.NewReader([]byte(out)))
	var all []T
	for pages := 0; ; {
		var page []T
		if err := dec.Decode(&page); err == io.EOF {
			return all, false, nil
		} else if err != nil {
			return nil, false, fmt.Errorf("gh api %s: %w", strings.SplitN(endpoint, "?", 2)[0], err)
		}
		if pages++; pages > MaxAPIPages {
			return all, true, nil
		}
		all = append(all, page...)
	}
}

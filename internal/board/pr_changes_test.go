package board

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// PR_CHANGES_REQUESTED fails a verified_pass task only from a human actor (the one release uses,
// in-process under the daemon too); it records the consumed review id, and every other code,
// agent or system actor, and imports stay refused.
func TestPRChangesRequestedMove(t *testing.T) {
	move := func(code string, actor eventlog.Actor, review int64) (Board, error) {
		b := boardWithTask(StatusVerifiedPass, 1)
		b.Tasks["t1"].VerifiedSHA, b.Tasks["t1"].ConsumedReviewID = "abc", 5
		e := ev(10, "verified_fail", eventlog.RunData{TaskRef: task("t1"), ErrorCode: code, MaxAttempts: 3, ReviewID: review, FeedbackSHA256: "f"})
		e.Actor = actor
		return Reduce(b, e)
	}
	human := eventlog.Actor{Kind: "human", ID: "u"}
	got, err := move(PRChangesRequested, human, 9)
	if err != nil {
		t.Fatal(err)
	}
	if tk := got.Tasks["t1"]; tk.Status != StatusVerifiedFail || tk.VerifiedSHA != "" || tk.LastError != PRChangesRequested || tk.ConsumedReviewID != 9 {
		t.Fatalf("%+v", tk)
	}
	if got, err := move(PRChangesRequested, human, 3); err != nil || got.Tasks["t1"].ConsumedReviewID != 5 {
		t.Fatalf("consumed id must never go down: %v %+v", err, got.Tasks["t1"])
	}
	for name, c := range map[string]struct {
		code  string
		actor eventlog.Actor
	}{
		"agent":           {PRChangesRequested, eventlog.Actor{Kind: "agent", ID: "r1"}},
		"system":          {PRChangesRequested, eventlog.Actor{Kind: "system", ID: "efk"}},
		"import-v2 actor": {PRChangesRequested, eventlog.Actor{Kind: "system", ID: ImportActorID}},
		"gate failure":    {"GATE_FAILED", human},
		"pending code":    {PRChangesPending, human},
		"no code":         {"", human},
	} {
		if _, err := move(c.code, c.actor, 9); err == nil || !strings.Contains(err.Error(), "illegal from verified_pass") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := move(OutputRejected, human, 0); err != nil {
		t.Fatalf("OUTPUT_REJECTED from a human: %v", err)
	}
}

// PR_CHANGES_PENDING parks a live verified_pass task like the other PR park codes.
func TestPRChangesPendingParks(t *testing.T) {
	b := boardWithTask(StatusVerifiedPass, 1)
	got, err := Reduce(b, ev(10, "blocked_human", eventlog.RunData{TaskRef: task("t1"), ErrorCode: PRChangesPending}))
	if err != nil || got.Tasks["t1"].Status != StatusBlockedHuman {
		t.Fatalf("%v %+v", err, got.Tasks["t1"])
	}
}

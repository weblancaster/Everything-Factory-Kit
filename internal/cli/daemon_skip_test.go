package cli

import (
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// A task whose step failed is skipped only while it stays in the same status on the same
// attempt. An unblock + retry that returns it to the same status on a new attempt (e.g. a second
// verified_pass after a PR_CONFLICT release) must be acted on again, not ignored until restart.
func TestSkipIsPerAttempt(t *testing.T) {
	d := &daemon{skip: map[string]string{}, busy: map[string]int{}}
	a6 := &board.Task{TaskID: "x", Status: board.StatusVerifiedPass, Attempt: 6}
	d.markSkip(a6)
	if !d.skipped(a6) {
		t.Fatal("same status, same attempt: want skipped")
	}
	a7 := &board.Task{TaskID: "x", Status: board.StatusVerifiedPass, Attempt: 7}
	if d.skipped(a7) {
		t.Fatal("same status, new attempt: want not skipped")
	}
	q := &board.Task{TaskID: "x", Status: board.StatusQueued, Attempt: 6}
	if d.skipped(q) {
		t.Fatal("new status: want not skipped")
	}
}

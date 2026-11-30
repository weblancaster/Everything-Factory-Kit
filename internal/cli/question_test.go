package cli

import (
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// questionSetup is workSetup with t1 claimed as run r1 by worker token tok-1.
func questionSetup(t *testing.T) {
	t.Helper()
	workSetup(t, "")
	seedClaimTier(t, "tok-1", "AUTO")
}

func askQuestion(t *testing.T, q string) {
	t.Helper()
	writeResult(t, "r1", `{"summary":"half done","question":`+q+`}`)
	if c, out, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 || !strings.Contains(out, `"status":"blocked_human"`) {
		t.Fatalf("submit: %d %s %s", c, out, e)
	}
	_ = os.Unsetenv("EFK_WORKER_TOKEN") // the human answers from their own shell
}

func TestSubmitQuestionBlocksForHuman(t *testing.T) {
	questionSetup(t)
	askQuestion(t, `"Postgres or SQLite?\u001b[31m"`)
	tk := task(t, "t1")
	if tk.Status != board.StatusBlockedHuman || tk.LastError != board.QuestionCode || tk.LastMessage != "Postgres or SQLite?" || tk.ArtifactsSHA256 != "" {
		t.Fatalf("%+v", tk)
	}
}

func TestSubmitQuestionTooLongIsInvalid(t *testing.T) {
	questionSetup(t)
	writeResult(t, "r1", `{"summary":"s","question":"`+strings.Repeat("q", 2001)+`"}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c == 0 || !strings.Contains(e, "RESULT_INVALID") || !strings.Contains(e, "2001 bytes") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusQueued || tk.LastError != "RESULT_INVALID" {
		t.Fatalf("%+v", tk)
	}
}

func TestPlanReviewCannotAsk(t *testing.T) {
	workSetup(t, "")
	seedReviewClaim(t, "tok-1", "plan_reviewer", "PLAN_REVIEW")
	writeResult(t, "r1", `{"summary":"s","question":"which?"}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c == 0 || !strings.Contains(e, "cannot ask a question") {
		t.Fatalf("%d %s", c, e)
	}
}

// A question key that is blank after sanitizing is a mistake, not a normal submit.
func TestSubmitBlankQuestionIsInvalid(t *testing.T) {
	questionSetup(t)
	writeResult(t, "r1", `{"summary":"waiting","question":"  \u001b[0m "}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c == 0 || !strings.Contains(e, "question is blank") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusQueued || tk.LastError != "RESULT_INVALID" {
		t.Fatalf("%+v", tk)
	}
}

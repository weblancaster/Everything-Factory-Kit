package cli

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// replySetup is questionSetup plus the `efk reply` verb.
func replySetup(t *testing.T) {
	t.Helper()
	questionSetup(t)
	Register("reply", Reply)
	t.Cleanup(func() { replyStdin = os.Stdin })
}

func conversation(t *testing.T) string {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	ex, err := taskConversation(ctx, s, eventlog.Blobs{Dir: ".factory/blobs/sha256"}, "t1")
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, e := range ex {
		b.WriteString(e.Summary + ">" + e.Question + "=" + e.Answer + ";")
		if !e.Answered {
			b.WriteString("open;")
		}
	}
	return b.String()
}

func TestReplyQueuesTaskWithAnswerAndKeepsAttempt(t *testing.T) {
	replySetup(t)
	askQuestion(t, `"Postgres or SQLite?"`)
	if a := task(t, "t1").Attempt; a != 1 {
		t.Fatalf("attempt before reply = %d, want 1", a)
	}
	if c, out, e := run(t, nil, "reply", "t1", "  SQLite, file under data/.  "); c != 0 || !strings.Contains(out, `"answered":true`) {
		t.Fatalf("reply: %d %s %s", c, out, e)
	}
	tk := task(t, "t1")
	if tk.Status != board.StatusQueued || tk.Attempt != 0 || tk.LastError != "" {
		t.Fatalf("%+v", tk)
	}
	if got := conversation(t); got != "half done>Postgres or SQLite?=SQLite, file under data/.;" {
		t.Fatal(got)
	}
}

func TestReplyFromStdin(t *testing.T) {
	replySetup(t)
	askQuestion(t, `"Which port?"`)
	replyStdin = strings.NewReader("--4747\nnot 8080\n")
	if c, _, e := run(t, nil, "reply", "t1", "--stdin"); c != 0 {
		t.Fatal(e)
	}
	if got := conversation(t); got != "half done>Which port?=--4747\nnot 8080;" {
		t.Fatalf("%q", got)
	}
}

func TestPlainUnblockLeavesQuestionUnanswered(t *testing.T) {
	replySetup(t)
	askQuestion(t, `"Which port?"`)
	if c, _, e := run(t, nil, "unblock", "t1"); c != 0 {
		t.Fatal(e)
	}
	if got := conversation(t); got != "half done>Which port?=;" {
		t.Fatal(got)
	}
	if a := task(t, "t1").Attempt; a != 0 {
		t.Fatalf("attempt = %d, want 0", a)
	}
}

func TestReplyRefusals(t *testing.T) {
	replySetup(t)
	for _, args := range [][]string{{"reply"}, {"reply", "t1"}, {"reply", "t1", "   "}, {"reply", "--stdin"}, {"reply", "t1", "a", "b"}} {
		if c, _, e := run(t, nil, args...); c == 0 || !strings.Contains(e, "USAGE") {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
	if c, _, e := run(t, nil, "reply", "t1", "yes"); c == 0 || !strings.Contains(e, "NO_QUESTION") {
		t.Fatalf("claimed task: %d %s", c, e)
	}
	if c, _, e := run(t, nil, "reply", "nope", "yes"); c == 0 || !strings.Contains(e, "TASK_NOT_FOUND") {
		t.Fatalf("unknown task: %d %s", c, e)
	}
	askQuestion(t, `"Which port?"`)
	if c, _, e := run(t, nil, "reply", "t1", strings.Repeat("a", 4001)); c == 0 || !strings.Contains(e, "REPLY_INVALID") {
		t.Fatalf("long answer: %d %s", c, e)
	}
	// --stdin: an over-long answer is refused whatever whitespace leads it, never cut to fit.
	replyStdin = strings.NewReader("\n" + strings.Repeat("a", 5000))
	if c, _, e := run(t, nil, "reply", "t1", "--stdin"); c == 0 || !strings.Contains(e, "REPLY_INVALID") {
		t.Fatalf("long stdin answer: %d %s", c, e)
	}
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": "r1"}, "reply", "t1", "yes"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("worker: %d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusBlockedHuman {
		t.Fatalf("refusals changed the task: %+v", tk)
	}
}

// Leading whitespace never costs answer bytes: 4000 bytes after trimming fit exactly.
func TestReplyFromStdinTrimsBeforeTheLimit(t *testing.T) {
	replySetup(t)
	askQuestion(t, `"Which port?"`)
	replyStdin = strings.NewReader("  " + strings.Repeat("a", 4000) + "\n")
	if c, _, e := run(t, nil, "reply", "t1", "--stdin"); c != 0 {
		t.Fatal(e)
	}
	if got := conversation(t); got != "half done>Which port?="+strings.Repeat("a", 4000)+";" {
		t.Fatalf("stored %d bytes", len(got))
	}
}

package cli

import (
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// askWorker asks once (first run), then submits normally; it runs in the workspace (the test dir).
const askWorker = `if [ -f asked ]; then echo '{"summary":"done"}' > "$EFK_RESULT_PATH"; else : > asked; echo '{"summary":"wired the server","question":"Which port?"}' > "$EFK_RESULT_PATH"; fi`

func TestNextCapsuleCarriesAnsweredQuestion(t *testing.T) {
	priorSetup(t, "  asker: {command: \". ./ask.sh\"}\n", "")
	Register("reply", Reply)
	if err := os.WriteFile("ask.sh", []byte(askWorker+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	queueRole(t, "asker", "t2")
	_, first := claimRun(t, "asker")
	if strings.Contains(first, "## Conversation with the human") || !strings.Contains(first, `"question": "<one question, at most 2000 bytes>"`) {
		t.Fatalf("first capsule:\n%s", first)
	}
	if tk := task(t, "t2"); tk.Status != board.StatusBlockedHuman || tk.LastMessage != "Which port?" {
		t.Fatalf("%+v", tk)
	}
	if c, _, e := run(t, nil, "reply", "t2", "Use 4747."); c != 0 {
		t.Fatal(e)
	}
	_, second := claimRun(t, "asker")
	for _, want := range []string{"# Task t2 (attempt 1)", "## Conversation with the human", "What that run had done: wired the server\n\nQuestion: Which port?", "Answer:\n\nUse 4747."} {
		if !strings.Contains(second, want) {
			t.Fatalf("second capsule lacks %q:\n%s", want, second)
		}
	}
	if tk := task(t, "t2"); tk.Status != board.StatusSubmitted {
		t.Fatalf("%+v", tk)
	}
}

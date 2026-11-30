package worker

import (
	"strings"
	"testing"
)

func TestConversationSectionEmptyWithoutAnswers(t *testing.T) {
	if got := ConversationSection(nil, "abc"); got != "" {
		t.Fatalf("nil: %q", got)
	}
	if got := ConversationSection([]Exchange{{Question: "q?"}}, "abc"); got != "" {
		t.Fatalf("unanswered only: %q", got)
	}
}

func TestConversationSectionRendersAnsweredInOrder(t *testing.T) {
	got := ConversationSection([]Exchange{
		{Question: "Use Postgres or SQLite?", Answer: "SQLite.", Answered: true},
		{Question: "Keep the old flag?", Answered: true},
		{Question: "Which port?", Summary: "wired the \u001b[1mserver", Answer: "4747", Answered: true},
		{Question: "still waiting?"},
	}, "n0nce")
	for _, want := range []string{
		"## Conversation with the human",
		"### Question 1\n\n<efk-data source=\"worker-question\" nonce=\"n0nce\">\nUse Postgres or SQLite?\n</efk-data nonce=\"n0nce\">\n\nAnswer:\n\nSQLite.",
		"### Question 2\n\n<efk-data source=\"worker-question\" nonce=\"n0nce\">\nKeep the old flag?\n</efk-data nonce=\"n0nce\">\n\nAnswer:\n\n(The human did not answer;",
		"### Question 3\n\n<efk-data source=\"worker-question\" nonce=\"n0nce\">\nWhat that run had done: wired the server\n\nQuestion: Which port?\n</efk-data nonce=\"n0nce\">\n\nAnswer:\n\n4747",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in:\n%s", want, got)
		}
	}
	if strings.Contains(got, "still waiting?") || strings.Contains(got, "### Question 4") {
		t.Fatalf("unanswered exchange rendered:\n%s", got)
	}
}

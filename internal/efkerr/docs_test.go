package efkerr

import (
	"os"
	"strings"
	"testing"
)

// The verify receipt codes' remediations are copied verbatim into docs/reference.md's error table.
func TestReceiptCodesDocumented(t *testing.T) {
	b, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, code := range []string{"GATE_FAILED", "RECEIPT_WRITE_FAILED", "INTERVIEW_CLARIFY_RUN_FAILED", "INTERVIEW_CLARIFY_TIMEOUT", "INTERVIEW_NO_HARNESS", "INTERVIEW_CLARIFY_BUSY"} {
		if row := "| `" + code + "` | " + remediations[code] + " |"; !strings.Contains(string(b), row) {
			t.Errorf("docs/reference.md lacks the row %q", row)
		}
	}
}

// The efk serve codes are documented the same way.
func TestServeCodesDocumented(t *testing.T) {
	b, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, code := range []string{"REMOTE_UNAUTHORIZED", "REMOTE_RATE_LIMITED", "REMOTE_ARGV_REJECTED", "REMOTE_EXEC_FAILED", "REMOTE_PEER_REFUSED", "SERVE_LISTEN_FAILED", "SERVE_STATE_CORRUPT", "SERVE_CLIENT_EXISTS", "SERVE_CLIENT_UNKNOWN", "SERVE_UNSUPPORTED"} {
		if row := "| `" + code + "` | " + remediations[code] + " |"; !strings.Contains(string(b), row) {
			t.Errorf("docs/reference.md lacks the row %q", row)
		}
	}
}

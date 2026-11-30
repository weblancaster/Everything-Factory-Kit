package cli

import (
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func TestPackDocumented(t *testing.T) {
	b, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	doc := string(b)
	if !strings.Contains(doc, "| `pack list \\| show <id> \\| install <id> \\| export [--id ID] [--name N] [--summary S] \\| validate (<file> \\| --stdin) \\| publish (<file> \\| --stdin) [--contact KIND:VALUE]` |") {
		t.Error("docs/reference.md lacks the pack row")
	}
	for _, code := range []string{"MARKET_FOLDER_IN_USE", "MARKET_KEY_MISMATCH", "MARKET_NO_INTENT", "MARKET_PACK_CHANGED", "MARKET_PACK_INVALID",
		"MARKET_PACK_NOT_FOUND", "MARKET_PACK_UNSAFE", "MARKET_PUBLISH_FAILED", "MARKET_UNREACHABLE"} {
		row := "| `" + code + "` | " + efkerr.New(code, "").Remediation + " |"
		if !strings.Contains(doc, row) {
			t.Errorf("docs/reference.md lacks %s", row)
		}
	}
	s, err := os.ReadFile("../../SECURITY.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(s), "an HTTPS POST of the pack to https://everythingfactory.io/api/packs for `efk pack publish`") {
		t.Error("SECURITY.md must name efk pack publish's POST to the relay among the network calls")
	}
	if strings.Contains(string(s), "your own `gh` for `efk pack publish`") {
		t.Error("SECURITY.md still says efk pack publish runs gh")
	}
}

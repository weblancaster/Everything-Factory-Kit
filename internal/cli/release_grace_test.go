package cli

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

// TestReleaseFallbackAbsentWithinGraceWaits: ci-github failed seconds ago and its fallback check
// `ci` is not in the rollup yet (the fallback job is still being created). Release must wait with
// CHECKS_PENDING, not fail the merge.
func TestReleaseFallbackAbsentWithinGraceWaits(t *testing.T) {
	releaseSetupCfg(t, "AUTO", sdlcCfg+"  check_fallbacks:\n    ci-github: ci\n")
	done := time.Now().UTC().Add(-2 * time.Second).Format(time.RFC3339)
	rollup := `[{"name":"ci-github","status":"COMPLETED","conclusion":"FAILURE","completedAt":"` + done + `"}]`
	rec := fakeGHBin(t, `if [ "$2" = view ]; then echo '{"baseRefName":"main","statusCheckRollup":`+rollup+`}'; exit 0; fi`+"\nexit 0")
	if c, _, e := run(t, nil, "release", "t1"); c == 0 || !strings.Contains(e, "CHECKS_PENDING") || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s", c, e)
	}
	if r, _ := os.ReadFile(rec); strings.Contains(string(r), "merge\n") {
		t.Fatal(string(r))
	}
}

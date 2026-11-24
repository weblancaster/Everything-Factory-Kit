package cli

import (
	"os"

	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
)

// callerHarness is the harness running this efk process, from its env, or "".
func callerHarness() string {
	id, _ := harness.Detect(os.Getenv)
	return id
}

// preferCaller puts the caller's harness first when the human named none.
// An explicit interview answer always wins.
func preferCaller(pref []string, caller string) []string {
	if len(pref) > 0 || caller == "" {
		return pref
	}
	return []string{caller}
}

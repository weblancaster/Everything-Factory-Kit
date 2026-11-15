package cli

import (
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
)

// Actor identity inputs. EFK_ACTOR_MODEL / EFK_ACTOR_HARNESS name the model and harness behind
// the caller and are recorded on the event's actor. Legacy EFK_MODEL, PI_MODEL (model) and
// EFK_HARNESS (harness) are read only when the new var is empty, with one deprecation warning
// per process.
var (
	idMu   sync.Mutex
	warned = map[string]bool{}
)

func resetIdentity() {
	idMu.Lock()
	defer idMu.Unlock()
	warned = map[string]bool{}
}

func identity(errw io.Writer) (model, harness string) {
	return identityVar(errw, "EFK_ACTOR_MODEL", "EFK_MODEL", "PI_MODEL"), identityVar(errw, "EFK_ACTOR_HARNESS", "EFK_HARNESS")
}

func identityVar(errw io.Writer, name string, legacy ...string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	for _, l := range legacy {
		if v := strings.TrimSpace(os.Getenv(l)); v != "" {
			idMu.Lock()
			if !warned[l] {
				warned[l] = true
				_, _ = fmt.Fprintf(errw, "deprecated: %s → %s\n", l, name)
			}
			idMu.Unlock()
			return v
		}
	}
	return ""
}

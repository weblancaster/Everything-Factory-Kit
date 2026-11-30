package harness

import (
	"fmt"
	"path/filepath"
	"strings"
)

// ProbeSpec is the argv of one harness CLI's non-interactive "am I signed in" command. It never
// prints a credential that efk reads: the runner discards its stdout and stderr and uses only the
// exit code. Argv[0] is the bare binary name.
type ProbeSpec struct {
	Argv []string
}

// AuthProber is the optional adapter method behind `efk diagnostics --probe-auth`. An adapter
// returns nil until its auth-status subcommand is verified against a real binary (review #298-7:
// never guess an unverified CLI flag); the probe is then reported as skipped.
type AuthProber interface {
	AuthProbe() *ProbeSpec
}

// AuthProbe is a's auth probe, or nil when it has none.
func AuthProbe(a Adapter) *ProbeSpec {
	if p, ok := a.(AuthProber); ok {
		return p.AuthProbe()
	}
	return nil
}

// Subcommands that print a credential: never run, whatever adapter asks for them.
var probeDenied = map[string]bool{"print-api-key": true, "print-bearer-token": true}

// CheckProbe refuses an auth probe whose argv would print a credential: `pi auth print-api-key`,
// `pi auth print-bearer-token`, any other `pi auth print-*`, and the denied subcommand names for
// any binary. A nil or empty probe is refused too.
func CheckProbe(p *ProbeSpec) error {
	if p == nil || len(p.Argv) == 0 || strings.TrimSpace(p.Argv[0]) == "" {
		return fmt.Errorf("auth probe has no command")
	}
	bin := strings.ToLower(strings.TrimSuffix(filepath.Base(p.Argv[0]), ".exe"))
	auth := false
	for _, a := range p.Argv[1:] {
		a = strings.ToLower(strings.TrimSpace(a))
		if probeDenied[a] || (bin == "pi" && auth && strings.HasPrefix(a, "print-")) {
			return fmt.Errorf("auth probe %q refused: %s prints a credential", bin, a)
		}
		if a == "auth" {
			auth = true
		}
	}
	return nil
}

// No built-in adapter has a verified auth-status subcommand yet: claude and codex are not
// installed where this was written, and agy 1.5.20, hermes and pi have no safe one (pi's `auth`
// only has print-api-key and print-bearer-token, which are denied above).
func (claude) AuthProbe() *ProbeSpec      { return nil }
func (codex) AuthProbe() *ProbeSpec       { return nil }
func (pi) AuthProbe() *ProbeSpec          { return nil }
func (hermes) AuthProbe() *ProbeSpec      { return nil }
func (antigravity) AuthProbe() *ProbeSpec { return nil }

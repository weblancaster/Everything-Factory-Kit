// Package worker spawns harness processes: allowlisted env, safe interpolation, process-group
// lifecycle, and the capsule a worker reads. Runtime package (may import kernel, not vice versa).
package worker

import (
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Env builds a worker's environment: exactly the allowlisted names present in parent, plus
// extra (EFK's own EFK_* vars, which win). secrets maps effect-secret names to their kind; an
// allowlisted secret is refused even though config validation already rejects it (defence in
// depth). Port of filterEnv (src/spawn.ts). Result is sorted KEY=VALUE.
func Env(parent, allow []string, secrets map[string]string, extra map[string]string) ([]string, error) {
	have := map[string]string{}
	for _, kv := range parent {
		if k, v, ok := strings.Cut(kv, "="); ok {
			have[k] = v
		}
	}
	out := map[string]string{}
	for _, n := range allow {
		if ghName(n) {
			continue // the user's GitHub login stays with EFK's effects, never a worker
		}
		if k, ok := secrets[n]; ok {
			return nil, efkerr.New("EFFECT_SECRET_IN_WORKER_ENV", fmt.Sprintf("env_allow: %s is a secret of effect %s; workers never get effect secrets", n, k))
		}
		if v, ok := have[n]; ok {
			out[n] = v
		}
	}
	for k, v := range extra {
		out[k] = v
	}
	if _, ok := out["GH_CONFIG_DIR"]; !ok {
		d, err := emptyGHConfigDir()
		if err != nil {
			return nil, err
		}
		out["GH_CONFIG_DIR"] = d
	}
	env := make([]string, 0, len(out))
	for k, v := range out {
		env = append(env, k+"="+v)
	}
	sort.Strings(env)
	return env, nil
}

// ghName reports whether n is a GitHub CLI / token variable a worker must never receive.
func ghName(n string) bool {
	return strings.HasPrefix(n, "GH_") || n == "GITHUB_TOKEN" || n == "GH_ENTERPRISE_TOKEN"
}

// emptyGHConfigDir returns a fresh empty dir for a worker's GH_CONFIG_DIR, so `gh` inside a worker
// finds no hosts.yml and no keyring entry name (the ambient login belongs to EFK's effects).
func emptyGHConfigDir() (string, error) {
	return os.MkdirTemp("", "efk-gh-empty-")
}

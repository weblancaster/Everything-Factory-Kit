package worker

import (
	"regexp"
	"strings"
)

// Vars are the placeholders a role command may use. Every value is single-quoted on substitution.
type Vars struct {
	CapsulePath, RunDir, ArtifactsDir, Root, Model string
}

// Shq single-quotes s for `sh -c`. Port of shq (src/spawn.ts).
func Shq(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

var placeholder = regexp.MustCompile(`\{(capsule_path|run_dir|artifacts_dir|root|model)\}`)

// Interpolate replaces {capsule_path|run_dir|artifacts_dir|root|model} with shell-quoted values;
// other braces are left untouched. Port of interpolate (src/spawn.ts).
func Interpolate(cmd string, v Vars) string {
	vals := map[string]string{"capsule_path": v.CapsulePath, "run_dir": v.RunDir, "artifacts_dir": v.ArtifactsDir, "root": v.Root, "model": v.Model}
	return placeholder.ReplaceAllStringFunc(cmd, func(m string) string { return Shq(vals[m[1:len(m)-1]]) })
}

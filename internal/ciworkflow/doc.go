// Package ciworkflow pins .github/workflows for a public repository: one GitHub-hosted job named
// `ci` (the check the main ruleset requires), no runner on anyone's own machine, no privileged fork
// triggers, a read-only token and SHA-pinned actions. It has no non-test code. See docs/ci.md.
package ciworkflow

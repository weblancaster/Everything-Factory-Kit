// Package ciworkflow pins the shape of .github/workflows/ci.yml: GitHub-hosted first, and the
// `ci` job runs the same gates on the self-hosted runner only when the hosted job never started.
// It has no non-test code. See docs/ci.md.
package ciworkflow

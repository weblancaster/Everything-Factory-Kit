package cli

import (
	"strings"
	"testing"
)

// AC12: a PRODUCE capsule lists every gate, sorted, as "name: command" under "Checks that will run".
func TestProduceCapsuleListsChecks(t *testing.T) {
	priorSetup(t, "", "gates:\n  commands:\n    test: \"go test ./...\"\n    lint: \"go vet ./... && test -z \\\"$(gofmt -l .)\\\"\"\n")
	_, c := claimRun(t, "engineer")
	want := "- Checks that will run:\n  - lint: go vet ./... && test -z \"$(gofmt -l .)\"\n  - test: go test ./...\n"
	if !strings.Contains(c, want) {
		t.Fatalf("want %q in:\n%s", want, c)
	}
}

// AC12: a PLAN capsule has no Checks line: planners write a plan, the gates never run on it.
func TestPlanCapsuleHasNoChecks(t *testing.T) {
	priorSetup(t, "  planner: {stage: PLAN, command: \""+resultWorker+"\"}\n", "gates:\n  commands:\n    test: \"go test ./...\"\n")
	queueRole(t, "planner", "p1")
	_, c := claimRun(t, "planner")
	if !strings.HasPrefix(c, "# Task p1 ") || strings.Contains(c, "Checks that will run") || strings.Contains(c, "go test ./...") {
		t.Fatalf("%s", c)
	}
}

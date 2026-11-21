package worker

import (
	"strings"
	"testing"
)

// AC1: the capsule says the deliver paths are absolute and outside the workspace, and names the env vars.
func TestCapsuleAbsolutePathsSentence(t *testing.T) {
	for _, review := range []bool{false, true} {
		b, err := Capsule{TaskID: "p.plan-review", Attempt: 1, Description: "x", Role: "r", Workspace: "/tmp/ws",
			ArtifactsDir: "/f/artifacts/r3", ResultPath: "/f/runs/r3/result.json", Review: review}.Render()
		if err != nil {
			t.Fatal(err)
		}
		c := string(b)
		for _, want := range []string{"Work (read code, run commands) in /tmp/ws.", "at these exact absolute paths, even though they are outside the workspace", "$EFK_RESULT_PATH", "/f/runs/r3/result.json"} {
			if !strings.Contains(c, want) {
				t.Fatalf("review=%v missing %q:\n%s", review, want, c)
			}
		}
		if strings.Contains(c, "$EFK_REVIEW_PATH") != review || (review && !strings.Contains(c, "/f/artifacts/r3/review.json")) {
			t.Fatalf("review=%v review path:\n%s", review, c)
		}
	}
}

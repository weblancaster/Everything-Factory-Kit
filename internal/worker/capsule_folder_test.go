package worker

import (
	"strings"
	"testing"
)

// A folder factory's capsule: the run folder is the output; no branch, PR title or effects; a
// retry is told the folder may hold the previous attempt's files.
func TestCapsuleFolder(t *testing.T) {
	c := Capsule{TaskID: "wf-scan-p1.s1", Attempt: 1, Description: "Pull movers.", Role: "wf-scan-s1",
		Workspace: "/desk/outputs/scan/20261125T150405Z-wf-scan-p1.s1", ArtifactsDir: "/desk/.factory/artifacts/r1",
		ResultPath: "/desk/.factory/runs/r1/result.json", Checks: []string{"test"}, Branch: "ignored-in-folder-mode",
		Folder: &CapsuleFolder{Root: "/desk"}}
	b, err := c.Render()
	if err != nil {
		t.Fatal(err)
	}
	golden(t, "capsule/folder.golden", b)
	s := string(b)
	for _, bad := range []string{"Conventional Commits", "PR title", "Commit your work", "ignored-in-folder-mode", "previous attempt"} {
		if strings.Contains(s, bad) {
			t.Errorf("folder capsule has %q", bad)
		}
	}
	c.Attempt, c.Folder.Reused = 2, true
	b, err = c.Render()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "This run folder may hold files from a previous attempt") {
		t.Fatalf("retry capsule:\n%s", b)
	}
}

package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func capsuleOf(t *testing.T, runID string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(".factory", "runs", runID, "capsule.md"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestReviewCapsuleNamesPathAndCheck(t *testing.T) { // AC-1, AC-5 (attempt 1)
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	daemonTicks(t, 1)
	rt := boardOf(t).Tasks["g1.plan-review"]
	c := capsuleOf(t, rt.RunID)
	dir, _ := filepath.Abs(".factory")
	want := filepath.Join(dir, "artifacts", rt.RunID, "review.json")
	instr := c[strings.Index(c, "Review this plan against the repository"):]
	instr = instr[:strings.Index(instr, "\n## ")]
	for _, s := range []string{want, "efk plan check-review " + want + " --plan g1", `"severity":"blocker"|"note"`} {
		if !strings.Contains(instr, s) {
			t.Fatalf("instruction lacks %q:\n%s", s, instr)
		}
	}
	if strings.Contains(c, "Previous attempt failed") {
		t.Fatal("attempt 1 capsule has retry feedback")
	}
}

func TestCheckReviewMatchesIngest(t *testing.T) { // AC-2
	reviewerSetup(t, passJSON, "")
	addGated(t, "g1")
	cases := map[string]string{
		"dupid":     `{"verdict":"PASS","findings":[{"id":"a","severity":"note","text":"x"},{"id":"a","severity":"note","text":"y"}]}`,
		"badsev":    `{"verdict":"PASS","findings":[{"id":"a","severity":"nit","text":"x"}]}`,
		"notext":    `{"verdict":"BLOCK","findings":[{"id":"a","severity":"blocker","text":" ","line":3}]}`,
		"noline":    `{"verdict":"BLOCK","findings":[{"id":"a","severity":"blocker","text":"x"}]}`,
		"rangeline": `{"verdict":"BLOCK","findings":[{"id":"a","severity":"blocker","text":"x","line":999}]}`,
	}
	b := boardOf(t)
	p, err := LoadPlan(b, blobsOf(), "g1")
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			_ = os.WriteFile("r.json", []byte(body), 0o644)
			_, _, verr := parseReview([]byte(body), reviewPlanText(p))
			if verr == nil {
				t.Fatal("case is valid")
			}
			msg, _ := json.Marshal(verr.Error())
			c, out, e := run(t, nil, "plan", "check-review", "r.json", "--plan", "g1")
			if c == 0 || !strings.Contains(e, "PLAN_REVIEW_INVALID") || !strings.Contains(e, strings.Trim(string(msg), `"`)) {
				t.Fatalf("%d %s %s", c, out, e)
			}
		})
	}
	_ = os.WriteFile("r.json", []byte(passJSON), 0o644)
	if c, out, e := run(t, nil, "plan", "check-review", "r.json", "--plan", "g1"); c != 0 || !strings.Contains(out, `"ok":true`) {
		t.Fatal(c, out, e)
	}
}

func TestIngestRelocatedReview(t *testing.T) { // AC-3
	for name, dest := range map[string]string{"runs-artifacts": `"$2/artifacts"`, "runs": `"$2"`} {
		t.Run(name, func(t *testing.T) {
			src := filepath.Join(t.TempDir(), "moved.txt")
			_ = os.WriteFile(src, []byte(passJSON), 0o644)
			reviewerSetup(t, "", "mkdir -p "+dest+" && cp "+src+" "+dest+"/review.json")
			addGated(t, "g1")
			daemonTicks(t, 1)
			_, out, e := run(t, nil, "daemon", "--once")
			if !strings.Contains(out, `"review_relocated"`) {
				t.Fatal(out, e)
			}
			if b := boardOf(t); b.Plans["g1"].Status != "approved" {
				t.Fatalf("%+v", b.Plans["g1"])
			}
		})
	}
}

func TestIngestRejectsOtherNames(t *testing.T) { // AC-4
	for _, n := range []string{"review.md", "plan-review.json"} {
		t.Run(n, func(t *testing.T) {
			src := filepath.Join(t.TempDir(), "moved.txt")
			_ = os.WriteFile(src, []byte(passJSON), 0o644)
			reviewerSetup(t, "", "cp "+src+" \"$1/"+n+"\"")
			addGated(t, "g1")
			daemonTicks(t, 2)
			rt := boardOf(t).Tasks["g1.plan-review"]
			if rt.Status != board.StatusVerifiedFail || rt.LastError != "PLAN_REVIEW_MISSING" || !strings.Contains(rt.LastMessage, n) {
				t.Fatalf("%+v", rt)
			}
		})
	}
}

func TestRetryCapsuleSaysWhy(t *testing.T) { // AC-5
	reviewerSetup(t, `{"verdict":"PASS","findings":[{"id":"a","severity":"nit","text":"x"}]}`, "")
	addGated(t, "g1")
	daemonTicks(t, 4) // run, ingest (fail), requeue, run again
	rt := boardOf(t).Tasks["g1.plan-review"]
	if rt.Attempt != 2 {
		t.Fatalf("%+v", rt)
	}
	c := capsuleOf(t, rt.RunID)
	if !strings.Contains(c, `Previous attempt failed: PLAN_REVIEW_INVALID: finding a: severity "nit" must be blocker or note`) {
		t.Fatal(c)
	}
}

func blobsOf() eventlog.Blobs {
	return eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}
}

func TestLocateReviewCanonicalWinsSameRunOnly(t *testing.T) {
	d := t.TempDir()
	put := func(p, s string) {
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		_ = os.WriteFile(p, []byte(s), 0o644)
	}
	put(filepath.Join(d, "artifacts", "r1", "review.json"), "canon")
	put(filepath.Join(d, "runs", "r1", "artifacts", "review.json"), "fb1")
	put(filepath.Join(d, "runs", "r1", "review.json"), "fb2")
	put(filepath.Join(d, "runs", "r2", "review.json"), "other")
	if raw, _, rel := locateReview(d, "r1"); string(raw) != "canon" || rel {
		t.Fatalf("%q %v", raw, rel)
	}
	_ = os.Remove(filepath.Join(d, "artifacts", "r1", "review.json"))
	if raw, _, rel := locateReview(d, "r1"); string(raw) != "fb1" || !rel {
		t.Fatalf("%q %v", raw, rel)
	}
	if _, found, _ := locateReview(d, "r3"); found != "" {
		t.Fatalf("read another run's review: %s", found)
	}
}

func TestRetrySectionEmptyMessage(t *testing.T) {
	if s := retrySection(&board.Task{Attempt: 1, LastError: "PLAN_REVIEW_MISSING"}); !strings.Contains(s, "Previous attempt failed: PLAN_REVIEW_MISSING\n") {
		t.Fatal(s)
	}
	if s := retrySection(&board.Task{Attempt: 0, LastError: "X"}); s != "" {
		t.Fatal(s)
	}
}

// A real hermes reviewer (run r-20261119T170952-c7c1c7e2) wrote the absolute artifacts path
// re-rooted under its workspace: <workspace>/.factory/artifacts/<run>/review.json. The daemon
// deletes the throwaway plan workspace before ingest, so the review was lost (PLAN_REVIEW_MISSING).
func TestIngestRescuesReviewWrittenUnderWorkspace(t *testing.T) {
	src := filepath.Join(t.TempDir(), "moved.txt")
	_ = os.WriteFile(src, []byte(passJSON), 0o644)
	reviewerSetup(t, "", `d="$PWD/.factory/artifacts/$(basename "$1")"; mkdir -p "$d" && cp `+src+` "$d/review.json"`)
	addGated(t, "g1")
	daemonTicks(t, 2)
	if b := boardOf(t); b.Plans["g1"].Status != "approved" {
		t.Fatalf("%+v %+v", b.Plans["g1"], b.Tasks["g1.plan-review"])
	}
}

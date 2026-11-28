package cli

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// verify records, on verified_pass, every applied gate's name, why each skipped gate was
// skipped, and the wall time of each gate that ran: the PR body's Verification table is
// rendered from this record. t1 stores lint in the gate cache (its test gate fails); t2 then
// gets lint from the cache, runs test, and skips e2e (red on the --base-dir baseline).
func TestVerifyRecordsGateNamesSkipsAndMillis(t *testing.T) {
	flag := filepath.Join(t.TempDir(), "ok")
	workSetup(t, "gates:\n  cache: \"on\"\n  fingerprint: \"echo tc1\"\n  baseline_red: allow\n  commands:\n"+
		"    e2e: \"test -d .git\"\n    lint: \"true\"\n    test: \"test -f "+flag+"\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status == board.StatusVerifiedPass {
		t.Fatalf("t1 verify: %d %s (want a verified_fail: %s is missing)", c, e, flag)
	}
	if err := os.WriteFile(flag, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "t2", Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t2", RunID: "r2"}, WorkerTokenSHA256: worker.TokenSHA("tok-2")}))
	submitted(t, "tok-2", "r2")
	if c, out, e := run(t, nil, "verify", "t2", "--base-dir", t.TempDir()); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	d := lastData(t, "verified_pass")
	if !slices.Equal(d.GateNames, []string{"e2e", "lint", "test"}) || d.GateSkipped["e2e"] != "baseline_red" || len(d.GateSkipped) != 1 {
		t.Fatalf("gate_names %v gate_skipped %v", d.GateNames, d.GateSkipped)
	}
	if _, ok := d.GateMS["test"]; !ok || len(d.GateMS) != 1 || d.GateCached["lint"] != "r1" {
		t.Fatalf("gate_ms %v (want test only: lint cached, e2e skipped), gate_cached %v", d.GateMS, d.GateCached)
	}
}

// result.json may carry not_tested and risks (lists of strings); submit keeps them in the
// recorded blob, and a non-string item is RESULT_INVALID like any other bad field.
func TestSubmitAcceptsNotTestedAndRisks(t *testing.T) {
	workSetup(t, "")
	seedClaim(t, "tok-1")
	writeResult(t, "r1", `{"summary":"s","not_tested":[1]}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c == 0 || !strings.Contains(e, "RESULT_INVALID") {
		t.Fatalf("%d %s", c, e)
	}
	seedReclaim(t, "tok-2")
	writeResult(t, "r2", `{"summary":"s","not_tested":["windows paths"],"risks":["cache keys change"]}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-2"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	r, err := SubmittedResult(factoryBlobs(), task(t, "t1").ArtifactsSHA256)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(r.NotTested, "|") != "windows paths" || strings.Join(r.Risks, "|") != "cache keys change" {
		t.Fatalf("%+v", r)
	}
}

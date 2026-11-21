package cli

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

func task(t *testing.T, id string) board.Task {
	t.Helper()
	b, err := store.Open(".factory", store.Options{}).Board(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if b.Tasks[id] == nil {
		t.Fatalf("no task %s", id)
	}
	return *b.Tasks[id]
}

func lastData(t *testing.T, typ string) eventlog.RunData {
	t.Helper()
	var d eventlog.RunData
	_ = store.Open(".factory", store.Options{}).Tail(context.Background(), 0, func(e eventlog.Event) error {
		if e.Type == typ {
			d = eventlog.RunData{}
			_ = json.Unmarshal(e.Data, &d)
		}
		return nil
	})
	return d
}

// workSetup applies a config with the given gates yaml and returns a registered env.
func workSetup(t *testing.T, gates string) {
	t.Helper()
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	for v, f := range map[string]VerbFunc{"pending": Pending(reg), "apply": Apply(reg), "submit": Submit, "verify": Verify(reg),
		"requeue": TaskVerb("requeue"), "unblock": TaskVerb("unblock"), "cancel": TaskVerb("cancel"), "board": Board} {
		Register(v, f)
	}
	_ = os.MkdirAll(".factory", 0o755)
	cfg := "roles:\n  engineer: {command: \"true\"}\n" + gates
	if err := os.WriteFile(".factory/efk.yaml", []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	_ = os.WriteFile(".gitignore", []byte(".factory/\n"), 0o644)
	gitT(t, "init", "-q")
	commitAll(t)
}

func gitT(t *testing.T, args ...string) string {
	t.Helper()
	c := exec.Command("git", append([]string{"-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"}, args...)...)
	b, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, b)
	}
	return strings.TrimSpace(string(b))
}

func commitAll(t *testing.T) string {
	t.Helper()
	gitT(t, "add", "-A")
	gitT(t, "commit", "-q", "--allow-empty", "-m", "c")
	return gitT(t, "rev-parse", "HEAD")
}

func writeResult(t *testing.T, runID, body string) {
	t.Helper()
	d := filepath.Join(".factory", "runs", runID)
	_ = os.MkdirAll(d, 0o700)
	if err := os.WriteFile(filepath.Join(d, "result.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestSubmitRequiresWorkerAndValidResult(t *testing.T) {
	workSetup(t, "")
	seedClaim(t, "tok-1")
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": ""}, "submit"); c == 0 || !strings.Contains(e, "WORKER_TOKEN_REQUIRED") {
		t.Fatalf("%d %s", c, e)
	}
	writeResult(t, "r1", "{not json")
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c == 0 || !strings.Contains(e, "RESULT_INVALID") {
		t.Fatalf("%d %s", c, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusQueued || tk.LastError != "RESULT_INVALID" {
		t.Fatalf("%+v", tk)
	}
	seedReclaim(t, "tok-2")
	writeResult(t, "r2", `{"summary":"did it","artifacts":["a.go"]}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-2"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusSubmitted || tk.ArtifactsSHA256 == "" {
		t.Fatalf("%+v", tk)
	}
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-2"}, "submit"); c == 0 || !strings.Contains(e, "TASK_NOT_CLAIMED") {
		t.Fatalf("%d %s", c, e)
	}
}

func seedReclaim(t *testing.T, tok string) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r2"}, WorkerTokenSHA256: worker.TokenSHA(tok)})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func submitted(t *testing.T, tok, runID string) {
	t.Helper()
	writeResult(t, runID, `{"summary":"s"}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": tok}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
}

func TestVerifyPassFailAndRetryLimit(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"test -f ok\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "verify", "t1"); c == 0 || !strings.Contains(e, "VERIFY_FROM_WORKER") {
		t.Fatalf("%d %s", c, e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || !strings.Contains(out, `"failed":["test"]`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	d := lastData(t, "verified_fail")
	if d.ErrorCode != "GATE_FAILED" || d.MaxAttempts != 2 || task(t, "t1").Status != board.StatusVerifiedFail {
		t.Fatalf("%+v %+v", d, task(t, "t1"))
	}
	if c, _, e := run(t, nil, "requeue", "t1"); c != 0 {
		t.Fatal(e)
	}
	seedReclaim(t, "tok-2")
	submitted(t, "tok-2", "r2")
	_, _, _ = run(t, nil, "verify", "t1")
	if tk := task(t, "t1"); tk.Status != board.StatusBlockedHuman {
		t.Fatalf("attempt 2 at limit 2: %+v", tk)
	}
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "x"}, "unblock", "t1"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("%d %s", c, e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "unblock", "t1"); c != 0 || task(t, "t1").Status != board.StatusQueued {
		t.Fatal(e)
	}
	seedReclaim(t, "tok-3")
	submitted(t, "tok-3", "r2")
	_ = os.WriteFile("ok", nil, 0o644)
	commitAll(t)
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%s %s", out, e)
	}
	if c, out, _ := run(t, nil, "board"); c != 0 || !strings.Contains(out, `"verified_pass"`) {
		t.Fatal(out)
	}
	if c, _, e := run(t, nil, "requeue", "t1"); c == 0 || !strings.Contains(e, "ILLEGAL_TRANSITION") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "cancel", "t1"); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("worker cancel verified_pass: %d %s", c, e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "cancel", "t1"); c != 0 || task(t, "t1").Status != board.StatusCancelled {
		t.Fatalf("cancel verified_pass: %d %s", c, e)
	}
}

func TestVerifyMaxAttemptsFromApplied(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"false\"\nretries:\n  max_attempts: 3\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	_, _, _ = run(t, nil, "verify", "t1")
	if d := lastData(t, "verified_fail"); d.MaxAttempts != 3 {
		t.Fatalf("%+v", d)
	}
}

func TestVerifyBaselineRed(t *testing.T) {
	for _, mode := range []string{"block", "allow"} {
		t.Run(mode, func(t *testing.T) {
			workSetup(t, "gates:\n  baseline_red: "+mode+"\n  commands:\n    lint: \"test -f lintok\"\n    test: \"true\"\n")
			base := t.TempDir()
			seedClaim(t, "tok-1")
			submitted(t, "tok-1", "r1")
			c, out, e := run(t, nil, "verify", "t1", "--base-dir", base)
			tk := task(t, "t1")
			if mode == "block" {
				if c == 0 || !strings.Contains(e, "BASELINE_RED") || tk.Status != board.StatusBlocked || tk.LastError != "BASELINE_RED" || tk.Attempt != 1 {
					t.Fatalf("%d %s %+v", c, e, tk)
				}
				return
			}
			if c != 0 || tk.Status != board.StatusVerifiedPass || !strings.Contains(out, `"skipped":["lint"]`) || lastData(t, "verified_pass").GateStatus != "baseline_red" {
				t.Fatalf("%d %s %s %+v", c, out, e, tk)
			}
		})
	}
}

func emitOther(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "other", Role: "engineer"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

// A concurrent, unrelated board write during the gate run must not discard the verdict.
func TestVerifySurvivesConcurrentBoardWrite(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"sleep 0.4\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	done := make(chan struct{})
	go func() { time.Sleep(100 * time.Millisecond); emitOther(t); close(done) }()
	c, _, e := run(t, nil, "verify", "t1")
	<-done
	if c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %+v", c, e, task(t, "t1"))
	}
}

// A second verifier for the same submission must not record a second verdict.
func TestVerifySecondVerifierRejected(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	ctx := context.Background()
	b, _ := store.Open(".factory", store.Options{}).Board(ctx)
	stale := *b.Tasks["t1"]
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err := recordVerdict(ctx, s, eventlog.Actor{Kind: "system", ID: "test"}, &stale, "verified_fail", eventlog.RunData{GateStatus: "fail"})
	if err == nil || !strings.Contains(err.Error(), "ILLEGAL_TRANSITION") {
		t.Fatalf("second verdict: %v", err)
	}
	n := 0
	_ = s.Tail(ctx, 0, func(ev eventlog.Event) error {
		if strings.HasPrefix(ev.Type, "verified_") {
			n++
		}
		return nil
	})
	if n != 1 {
		t.Fatalf("%d verdicts", n)
	}
}

func TestVerifyGatesEmptyNeverPasses(t *testing.T) {
	t.Run("no commands", func(t *testing.T) {
		workSetup(t, "")
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "GATES_EMPTY") || task(t, "t1").Status != board.StatusSubmitted {
			t.Fatalf("%d %s %+v", c, e, task(t, "t1"))
		}
	})
	t.Run("all skipped by baseline", func(t *testing.T) {
		workSetup(t, "gates:\n  baseline_red: allow\n  commands:\n    lint: \"test -f lintok\"\n")
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		if c, _, e := run(t, nil, "verify", "t1", "--base-dir", t.TempDir()); c == 0 || !strings.Contains(e, "GATES_EMPTY") || task(t, "t1").Status == board.StatusVerifiedPass {
			t.Fatalf("%d %s %+v", c, e, task(t, "t1"))
		}
	})
}

func TestVerifyTestsCommittedTree(t *testing.T) {
	t.Run("dirty", func(t *testing.T) {
		workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		_ = os.WriteFile("wip", nil, 0o644)
		if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "HEAD_MOVED") || task(t, "t1").Status != board.StatusSubmitted {
			t.Fatalf("%d %s", c, e)
		}
	})
	t.Run("moved during gates", func(t *testing.T) {
		workSetup(t, "gates:\n  commands:\n    test: \"git -c user.name=x -c user.email=x@x commit -q --allow-empty -m sneak\"\n")
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "HEAD_MOVED") || task(t, "t1").Status != board.StatusSubmitted {
			t.Fatalf("%d %s", c, e)
		}
	})
	t.Run("pr head differs", func(t *testing.T) {
		workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
		seedClaim(t, "tok-1")
		writeResult(t, "r1", `{"summary":"s","pr":{"repo":"o/r","number":1,"head_sha":"deadbeef"}}`)
		if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
			t.Fatal(e)
		}
		unsetEnv(t, "EFK_WORKER_TOKEN")
		if c, _, e := run(t, nil, "verify", "t1"); c == 0 || !strings.Contains(e, "HEAD_MOVED") {
			t.Fatalf("%d %s", c, e)
		}
	})
	t.Run("pass records verified_sha", func(t *testing.T) {
		workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
		head := gitT(t, "rev-parse", "HEAD")
		seedClaim(t, "tok-1")
		writeResult(t, "r1", `{"summary":"s","effects":[{"kind":"later"}]}`)
		if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
			t.Fatal(e)
		}
		unsetEnv(t, "EFK_WORKER_TOKEN")
		if c, _, e := run(t, nil, "verify", "t1"); c != 0 || lastData(t, "verified_pass").VerifiedSHA != head {
			t.Fatalf("%d %s %+v", c, e, lastData(t, "verified_pass"))
		}
	})
}

// AC-5: verified_pass records cached gates and their source run id. With --base-dir at the same
// tree the baseline run stores the pass and the workspace run is answered from the cache.
func TestVerifyRecordsCachedGates(t *testing.T) {
	counter := filepath.Join(t.TempDir(), "count")
	workSetup(t, "gates:\n  cache: \"on\"\n  fingerprint: \"echo tc1\"\n  commands:\n    test: \"echo x >> "+counter+"\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	base, _ := os.Getwd()
	if c, out, e := run(t, nil, "verify", "t1", "--base-dir", base); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
	b, _ := os.ReadFile(counter)
	if n := strings.Count(string(b), "x"); n != 1 {
		t.Fatalf("gate command ran %d times, want 1 (second run cached)", n)
	}
	if d := lastData(t, "verified_pass"); d.GateCached["test"] != "r1" {
		t.Fatalf("gate_cached = %+v", d.GateCached)
	}
}

func seedReviewClaim(t *testing.T, tok, role, stage string) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t1", Role: role, Stage: stage}); err != nil {
			return err
		}
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}, WorkerTokenSHA256: worker.TokenSHA(tok)})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

const extraResult = `{"summary":"reviewed","verdict":"pass","blockers":[],"outcome":"ok"}`

func TestReviewerExtraFieldsWithReviewJSONSubmitted(t *testing.T) {
	workSetup(t, "")
	seedReviewClaim(t, "tok-1", "plan_reviewer", "PLAN_REVIEW")
	writeResult(t, "r1", extraResult)
	ad := filepath.Join(".factory", "artifacts", "r1")
	_ = os.MkdirAll(ad, 0o755)
	_ = os.WriteFile(filepath.Join(ad, "review.json"), []byte(`{"verdict":"pass","findings":[]}`), 0o644)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	tk := task(t, "t1")
	if tk.Status != board.StatusSubmitted {
		t.Fatalf("%+v", tk)
	}
	blob, err := (eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}).Get(tk.ArtifactsSHA256)
	if err != nil || strings.Contains(string(blob), "verdict") || !strings.Contains(string(blob), "reviewed") {
		t.Fatalf("%s %v", blob, err)
	}
}

func TestReviewerExtraFieldsWithoutReviewJSONInvalid(t *testing.T) {
	workSetup(t, "")
	seedReviewClaim(t, "tok-1", "plan_reviewer", "PLAN_REVIEW")
	writeResult(t, "r1", extraResult)
	want, _ := filepath.Abs(filepath.Join(".factory", "artifacts", "r1", "review.json"))
	c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit")
	if c == 0 || !strings.Contains(e, "RESULT_INVALID") || !strings.Contains(e, want) {
		t.Fatalf("%d %s (want path %s)", c, e, want)
	}
}

func TestEngineerExtraFieldStillInvalid(t *testing.T) {
	workSetup(t, "")
	seedClaim(t, "tok-1")
	writeResult(t, "r1", `{"summary":"s","verdict":"pass"}`)
	ad := filepath.Join(".factory", "artifacts", "r1")
	_ = os.MkdirAll(ad, 0o755)
	_ = os.WriteFile(filepath.Join(ad, "review.json"), []byte(`{}`), 0o644)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c == 0 || !strings.Contains(e, "RESULT_INVALID") || !strings.Contains(e, "unknown field") {
		t.Fatalf("%d %s", c, e)
	}
}

package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// setWorker replaces the engineer command of daemonSetup with cmd (a shell line) and applies it.
func setWorker(t *testing.T, cmd string) {
	t.Helper()
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	i, j := strings.Index(string(cfg), "command: "), strings.Index(string(cfg), ", env_allow")
	q, _ := json.Marshal(cmd)
	_ = os.WriteFile(".factory/efk.yaml", []byte(string(cfg[:i])+"command: "+string(q)+string(cfg[j:])), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

// AC2: every worker gets EFK_RESULT_PATH and EFK_ARTIFACTS_DIR; EFK_REVIEW_PATH only for PLAN_REVIEW.
func TestWorkerEnvResultPath(t *testing.T) {
	daemonSetup(t, "AUTO")
	dump, _ := filepath.Abs("env.txt")
	setWorker(t, "env > "+dump+"; exit 0")
	daemonTicks(t, 1)
	tk := task(t, "p.a")
	b, _ := os.ReadFile(dump)
	abs, _ := filepath.Abs(".factory")
	want := "EFK_RESULT_PATH=" + filepath.Join(abs, "runs", tk.RunID, "result.json") + "\n"
	if !strings.Contains(string(b), want) || !strings.Contains(string(b), "EFK_ARTIFACTS_DIR="+filepath.Join(abs, "artifacts", tk.RunID)+"\n") {
		t.Fatalf("missing %q in\n%s", want, b)
	}
	if strings.Contains(string(b), "EFK_REVIEW_PATH=") {
		t.Fatal("EFK_REVIEW_PATH set for a builder")
	}
}

func TestReviewerEnvReviewPath(t *testing.T) {
	reviewerSetup(t, passJSON, "env > ROOT/env.txt")
	addGated(t, "g1")
	daemonTicks(t, 1)
	rt := boardOf(t).Tasks["g1.plan-review"]
	b, _ := os.ReadFile("env.txt")
	abs, _ := filepath.Abs(".factory")
	if !strings.Contains(string(b), "EFK_REVIEW_PATH="+filepath.Join(abs, "artifacts", rt.RunID, "review.json")+"\n") {
		t.Fatalf("%s", b)
	}
}

// AC3 + AC6: a misplaced result.json in the run's artifacts dirs is recovered; with none, the
// first NO_RESULT requeues and the second blocks (all roles).
func TestSettleRecoversMisplacedResult(t *testing.T) {
	for _, rel := range []string{"artifacts/result.json", "artifacts/p.a/result.json"} {
		t.Run(rel, func(t *testing.T) {
			daemonSetup(t, "AUTO")
			setWorker(t, `echo done > out.txt && git add out.txt && git -c user.name=w -c user.email=w@w -c commit.gpgsign=false commit -qm work && mkdir -p "$(dirname {run_dir}/`+rel+`)" && echo '{"summary":"moved"}' > {run_dir}/`+rel)
			daemonTicks(t, 1)
			tk := task(t, "p.a")
			if tk.Status == board.StatusBlocked || tk.Status == board.StatusQueued || tk.LastError == "NO_RESULT" {
				t.Fatalf("%+v", tk)
			}
			if b, _ := os.ReadFile(filepath.Join(".factory", "runs", tk.RunID, "result.json")); !strings.Contains(string(b), "moved") {
				t.Fatalf("canonical %q", b)
			}
		})
	}
}

// Regression guard: on main nothing is ever rescued, so these pass there too; they pin that the
// rescue added by this fix never follows symlinks or reads oversize/non-regular files.
func TestSettleRefusesUnsafeMisplacedResult(t *testing.T) {
	secret := filepath.Join(t.TempDir(), "secret.json")
	_ = os.WriteFile(secret, []byte(`{"summary":"CANARY"}`), 0o600)
	outDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(outDir, "p.a"), 0o700)
	_ = os.WriteFile(filepath.Join(outDir, "result.json"), []byte(`{"summary":"CANARY"}`), 0o600)
	_ = os.WriteFile(filepath.Join(outDir, "p.a", "result.json"), []byte(`{"summary":"CANARY"}`), 0o600)
	big := filepath.Join(t.TempDir(), "big")
	_ = os.WriteFile(big, []byte(`{"summary":"`+strings.Repeat("x", maxRescuedReview)+`"}`), 0o600)
	cases := map[string]string{
		"symlinked file":          `mkdir -p {run_dir}/artifacts && ln -s ` + secret + ` {run_dir}/artifacts/result.json`,
		"symlinked task file":     `mkdir -p {run_dir}/artifacts/p.a && ln -s ` + secret + ` {run_dir}/artifacts/p.a/result.json`,
		"symlinked artifacts dir": `ln -s ` + outDir + ` {run_dir}/artifacts`,
		"symlinked task dir":      `mkdir -p {run_dir}/artifacts && ln -s ` + filepath.Join(outDir, "p.a") + ` {run_dir}/artifacts/p.a`,
		"oversize":                `mkdir -p {run_dir}/artifacts && cp ` + big + ` {run_dir}/artifacts/result.json`,
		"fifo":                    `mkdir -p {run_dir}/artifacts && mkfifo {run_dir}/artifacts/result.json`,
	}
	for name, cmd := range cases {
		t.Run(name, func(t *testing.T) {
			daemonSetup(t, "AUTO")
			setWorker(t, cmd+"; exit 0")
			daemonTicks(t, 1)
			tk := task(t, "p.a")
			if tk.LastError != "NO_RESULT" {
				t.Fatalf("%+v", tk)
			}
			if b, err := os.ReadFile(filepath.Join(".factory", "runs", tk.RunID, "result.json")); err == nil {
				t.Fatalf("copied %q", b)
			}
		})
	}
}

// Regression guard (passes on main by design): the rescue must never overwrite a canonical result.
func TestSettleCanonicalResultWins(t *testing.T) {
	daemonSetup(t, "AUTO")
	setWorker(t, `echo done > out.txt && git add out.txt && git -c user.name=w -c user.email=w@w -c commit.gpgsign=false commit -qm work && mkdir -p {run_dir}/artifacts && echo '{"summary":"stray"}' > {run_dir}/artifacts/result.json && echo '{"summary":"canon"}' > {run_dir}/result.json`)
	daemonTicks(t, 1)
	tk := task(t, "p.a")
	if b, _ := os.ReadFile(filepath.Join(".factory", "runs", tk.RunID, "result.json")); !strings.Contains(string(b), "canon") {
		t.Fatalf("%q", b)
	}
}

// AC6 + AC7: one automatic retry per lineage; a manual unblock resets it; replay is identical.
func TestNoResultRetriesOnceThenBlocks(t *testing.T) {
	daemonSetup(t, "AUTO")
	gitT(t, "push", "-q", "origin", "main") // a retry re-syncs its worktree from origin/main
	setWorker(t, "true")
	Register("unblock", TaskVerb("unblock"))
	daemonTicks(t, 1)
	if tk := task(t, "p.a"); tk.Status != board.StatusQueued || tk.LastError != "NO_RESULT" {
		t.Fatalf("first: %+v", tk)
	}
	daemonTicks(t, 1)
	if tk := task(t, "p.a"); tk.Status != board.StatusBlocked || tk.LastError != "NO_RESULT" || tk.Attempt != 2 || tk.NoResultCount != 2 {
		t.Fatalf("second: %+v", tk)
	}
	if c, _, e := run(t, nil, "unblock", "p.a"); c != 0 {
		t.Fatal(e)
	}
	daemonTicks(t, 1)
	if tk := task(t, "p.a"); tk.Status != board.StatusQueued || tk.LastError != "NO_RESULT" {
		t.Fatalf("after unblock: %+v", tk)
	}
	daemonTicks(t, 1)
	if tk := task(t, "p.a"); tk.Status != board.StatusBlocked {
		t.Fatalf("fourth: %+v", tk)
	}
	assertReplayEqual(t)
}

func TestNoResultRetryForReviewer(t *testing.T) {
	reviewerSetup(t, "", "exit 0")
	addGated(t, "g1")
	daemonTicks(t, 1)
	if rt := boardOf(t).Tasks["g1.plan-review"]; rt.Status != board.StatusQueued || rt.LastError != "NO_RESULT" {
		t.Fatalf("%+v", rt)
	}
	daemonTicks(t, 1)
	if rt := boardOf(t).Tasks["g1.plan-review"]; rt.Status != board.StatusBlocked || rt.LastError != "NO_RESULT" {
		t.Fatalf("%+v", rt)
	}
}

// AC4: a reviewer that writes result.json + review.json into its cwd (the temp workspace) is
// recovered before settle, so the review is not blocked.
func TestDaemonPlanRescuesWorkspaceResult(t *testing.T) {
	src := filepath.Join(t.TempDir(), "r.json")
	_ = os.WriteFile(src, []byte(passJSON), 0o644)
	reviewerSetup(t, "", "mkdir -p .factory/artifacts/$(basename $1) && cp "+src+" .factory/artifacts/$(basename $1)/review.json && echo '{\"summary\":\"ws\"}' > result.json; exit 0")
	addGated(t, "g1")
	daemonTicks(t, 2)
	rt := boardOf(t).Tasks["g1.plan-review"]
	if rt.LastError == "NO_RESULT" || rt.Status == board.StatusBlocked || rt.Status == board.StatusQueued {
		t.Fatalf("%+v", rt)
	}
	if b, _ := os.ReadFile(filepath.Join(".factory", "runs", rt.RunID, "result.json")); !strings.Contains(string(b), `"ws"`) {
		t.Fatalf("%q", b)
	}
}

// AC5: locateReview refuses a symlinked review.json in an existing reviewDirs entry.
func TestLocateReviewRefusesSymlinks(t *testing.T) {
	fd := t.TempDir()
	secret := filepath.Join(t.TempDir(), "s")
	_ = os.WriteFile(secret, []byte("CANARY"), 0o600)
	for _, d := range []string{filepath.Join(fd, "runs", "r1"), filepath.Join(fd, "runs", "r1", "artifacts")} {
		_ = os.MkdirAll(d, 0o700)
		_ = os.Symlink(secret, filepath.Join(d, "review.json"))
	}
	if raw, found, _ := locateReview(fd, "r1"); found != "" || strings.Contains(string(raw), "CANARY") {
		t.Fatalf("read %q from %s", raw, found)
	}
	// The new task dir is found.
	d := filepath.Join(fd, "runs", "r2", "artifacts", "p.plan-review")
	_ = os.MkdirAll(d, 0o700)
	_ = os.WriteFile(filepath.Join(d, "review.json"), []byte("{}"), 0o600)
	if _, found, rel := locateReview(fd, "r2", "p.plan-review"); found == "" || !rel {
		t.Fatal("task-dir review not found")
	}
}

func TestReadConfined(t *testing.T) {
	base := t.TempDir()
	_ = os.MkdirAll(filepath.Join(base, "a"), 0o700)
	_ = os.WriteFile(filepath.Join(base, "a", "f"), []byte("ok"), 0o600)
	if b, err := readConfined(base, "a/f", 10); err != nil || string(b) != "ok" {
		t.Fatal(b, err)
	}
	for _, rel := range []string{"../x", "a/../a/f", "/a/f", "", "a//f"} {
		if _, err := readConfined(base, rel, 10); err == nil {
			t.Fatalf("accepted %q", rel)
		}
	}
	if _, err := readConfined(base, "a/f", 1); err == nil {
		t.Fatal("oversize accepted")
	}
	_ = syscall.Mkfifo(filepath.Join(base, "p"), 0o600)
	if _, err := readConfined(base, "p", 10); err == nil {
		t.Fatal("fifo accepted")
	}
}

// tailConfined returns the last max bytes of a confined regular file and whether it cut; it
// refuses what readConfined refuses (symlinked file or dir, FIFO, ..) without blocking, and max <= 0.
func TestTailConfined(t *testing.T) {
	base := t.TempDir()
	_ = os.WriteFile(filepath.Join(base, "f"), []byte("0123456789"), 0o600)
	if b, cut, err := tailConfined(base, "f", 4); err != nil || string(b) != "6789" || !cut {
		t.Fatal(string(b), cut, err)
	}
	if b, cut, err := tailConfined(base, "f", 10); err != nil || string(b) != "0123456789" || cut {
		t.Fatal(string(b), cut, err)
	}
	out := t.TempDir()
	_ = os.WriteFile(filepath.Join(out, "f"), []byte("CANARY"), 0o600)
	_ = os.Symlink(out, filepath.Join(base, "d"))
	_ = os.Symlink(filepath.Join(base, "f"), filepath.Join(base, "l"))
	_ = syscall.Mkfifo(filepath.Join(base, "p"), 0o600)
	for _, rel := range []string{"l", "d/f", "p", "../f", "missing"} {
		if _, _, err := tailConfined(base, rel, 4); err == nil {
			t.Fatalf("accepted %q", rel)
		}
	}
	for _, max := range []int64{0, -1} {
		if _, _, err := tailConfined(base, "f", max); err == nil {
			t.Fatalf("accepted max %d", max)
		}
	}
}

// AC8 + AC10: a draft plan whose review is blocked is listed once as review-stuck:<plan> with the
// error code, task id and the first worker.log line; no token.
func TestPendingReviewStuck(t *testing.T) {
	reviewerSetup(t, "", "echo 'hermes -z: agent failed: No usable credentials'; echo second line; exit 0")
	addGated(t, "g1")
	if it := pendingByID(t, "review-stuck:g1"); it != nil {
		t.Fatalf("running review listed: %v", it)
	}
	daemonTicks(t, 2)
	it := pendingByID(t, "review-stuck:g1")
	if it == nil || it["error_code"] != "NO_RESULT" || it["task_id"] != "g1.plan-review" || it["token"] != nil ||
		it["log_line"] != "hermes -z: agent failed: No usable credentials" || !strings.Contains(it["what"].(string), "efk unblock g1.plan-review") {
		t.Fatalf("%v", it)
	}
	_, out, _ := run(t, nil, "pending")
	n := 0
	for _, l := range strings.Split(out, "\n") {
		if strings.Contains(l, "g1.plan-review") {
			n++
		}
	}
	if n != 1 {
		t.Fatal(out)
	}
}

// assertReplayEqual rebuilds the board from events.jsonl alone and compares it with the store's board.
func assertReplayEqual(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	got, err := store.Open(".factory", store.Options{}).Board(ctx)
	if err != nil {
		t.Fatal(err)
	}
	replayed := board.New()
	if err := eventlog.ReadFrom(ctx, filepath.Join(".factory", "events.jsonl"), 0, "", 0, func(e eventlog.Event, _ int64) error {
		return board.Apply(&replayed, e)
	}); err != nil {
		t.Fatal(err)
	}
	a, _ := json.Marshal(got)
	b, _ := json.Marshal(replayed)
	if string(a) != string(b) {
		t.Fatalf("replay differs:\n%s\n%s", a, b)
	}
}

// AC10: only a blocked review is review-stuck; blocked_human (listed as task:) and running reviews are not.
func TestReviewStuckItemsStatuses(t *testing.T) {
	cfg := &config.Config{Roles: map[string]config.Role{"plan_reviewer": {Stage: "PLAN_REVIEW"}}}
	for st, want := range map[string]int{board.StatusBlocked: 1, board.StatusBlockedHuman: 0, board.StatusQueued: 0, board.StatusClaimed: 0} {
		b := board.New()
		b.Plans["g1"] = &board.Plan{Status: "draft"}
		b.Tasks["g1.plan-review"] = &board.Task{TaskID: "g1.plan-review", Stage: "PLAN_REVIEW", Status: st, LastError: "NO_RESULT"}
		if got := len(reviewStuckItems(b, cfg)); got != want {
			t.Errorf("%s: %d items", st, got)
		}
		n := 0
		for _, it := range pendingItems(b, nil, cfg, nil, eventlog.Blobs{}) {
			if strings.Contains(it.ID, "g1") {
				n++
			}
		}
		if st == board.StatusBlockedHuman && n != 1 {
			t.Errorf("blocked_human listed %d times", n)
		}
	}
	if got := len(reviewStuckItems(board.Board{}, nil)); got != 0 {
		t.Fatal("gate off listed")
	}
}

// firstLogLine is new in this fix; on main this test does not compile.
func TestFirstLogLine(t *testing.T) {
	fd := t.TempDir()
	rd := filepath.Join(fd, "runs", "r1")
	_ = os.MkdirAll(rd, 0o700)
	if firstLogLine(fd, "r1") != "" {
		t.Fatal("missing log")
	}
	_ = os.WriteFile(filepath.Join(rd, "worker.log"), []byte(""), 0o600)
	if firstLogLine(fd, "r1") != "" {
		t.Fatal("empty log")
	}
	_ = os.WriteFile(filepath.Join(rd, "worker.log"), []byte("\n  \n"+strings.Repeat("é", 300)+"\nnext\n"), 0o600)
	if l := firstLogLine(fd, "r1"); len(l) > maxLogLine+3 || !strings.HasPrefix(l, "é") {
		t.Fatalf("%q", l)
	}
	_ = os.WriteFile(filepath.Join(rd, "worker.log"), []byte(strings.Repeat("y", 2<<20)), 0o600)
	if l := firstLogLine(fd, "r1"); !strings.HasPrefix(l, "yyy") {
		t.Fatal("big log")
	}
	secret := filepath.Join(t.TempDir(), "s")
	_ = os.WriteFile(secret, []byte("CANARY"), 0o600)
	_ = os.Remove(filepath.Join(rd, "worker.log"))
	_ = os.Symlink(secret, filepath.Join(rd, "worker.log"))
	if l := firstLogLine(fd, "r1"); l != "" {
		t.Fatalf("followed symlink: %q", l)
	}
	if firstLogLine(fd, "../r1") != "" {
		t.Fatal("traversal")
	}
}

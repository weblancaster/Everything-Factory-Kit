package cli

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

// workerScript is a fake worker: it commits a file on its branch, writes result.json, and lets
// EFK submit for it (no `efk` binary needed on PATH in tests).
const workerScript = `sh -c 'echo done > out.txt && git add out.txt && git -c user.name=w -c user.email=w@w -c commit.gpgsign=false commit -qm work && echo "{\\"summary\\":\\"did it\\"}" > {run_dir}/result.json'`

func daemonSetup(t *testing.T, tier string) (*effect.Registry, string) {
	t.Helper()
	return daemonSetupFloor(t, tier, "")
}

// daemonSetupFloor is daemonSetup with an applied git.merge_pr.tier floor of mergeTier ("" writes
// the config daemonSetup always wrote: no tier) and plan p.md at planTier.
func daemonSetupFloor(t *testing.T, planTier, mergeTier string) (*effect.Registry, string) {
	t.Helper()
	t.Chdir(t.TempDir())
	remote := t.TempDir()
	gitT(t, "init", "-q", "--bare", remote)
	gitT(t, "init", "-q", "-b", "main")
	gitT(t, "remote", "add", "origin", remote)
	_ = os.WriteFile(".gitignore", []byte(".factory/\n.worktrees/\n"), 0o644)
	commitAll(t)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	for v, f := range map[string]VerbFunc{"pending": Pending(reg), "apply": Apply(reg), "plan": Plan(reg), "board": Board,
		"daemon": Daemon(reg, sdlc.PRGates{}), "approve": Approve(reg)} {
		Register(v, f)
	}
	_ = os.MkdirAll(".factory", 0o755)
	merge := "{enabled: true}"
	if mergeTier != "" {
		merge = "{enabled: true, tier: " + mergeTier + "}"
	}
	cfg := "roles:\n  engineer: {stage: PRODUCE, command: \"" + strings.ReplaceAll(workerScript, `"`, `\"`) + "\", env_allow: [PATH, HOME]}\n" +
		"effects:\n  gh.pr_create: {enabled: true}\n  git.merge_pr: " + merge + "\n" +
		"gates:\n  commands:\n    test: \"test -f out.txt\"\nsdlc:\n  repos: [o/r]\n  base_branches: [main]\n"
	if err := os.WriteFile(".factory/efk.yaml", []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	_ = os.WriteFile("p.md", []byte("tier: "+planTier+"\n## a: Write out.txt\n"), 0o644)
	if c, _, e := run(t, nil, "plan", "add", "p.md"); c != 0 {
		t.Fatal(e)
	}
	return reg, remote
}

func TestDaemonOnceDrivesPlanToRelease(t *testing.T) {
	_, remote := daemonSetup(t, "AUTO")
	rec := fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/5; fi; exit 0`)
	for i := 0; i < 3 && task(t, "p.a").Status != board.StatusReleased; i++ {
		if c, out, e := run(t, nil, "daemon", "--once"); c != 0 {
			t.Fatalf("%d %s %s", c, out, e)
		}
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusReleased {
		t.Fatalf("%+v", tk)
	}
	if got := gitT(t, "--git-dir", remote, "rev-parse", "refs/heads/efk/p.a"); got == "" {
		t.Fatal("branch not pushed")
	}
	r, _ := os.ReadFile(rec)
	if !strings.Contains(string(r), "--head\nefk/p.a\n") || !strings.Contains(string(r), "merge\n5\n") || strings.Contains(string(r), "GH_TOKEN=") {
		t.Fatal(string(r))
	}
}

func TestDaemonWaitsForHumanTier(t *testing.T) {
	daemonSetup(t, "HUMAN")
	fakeGHBin(t, `if [ "$2" = create ]; then echo https://github.com/o/r/pull/5; fi; exit 0`)
	for i := 0; i < 3; i++ {
		_, _, _ = run(t, nil, "daemon", "--once")
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v", tk)
	}
	if c, out, _ := run(t, nil, "pending"); c != 0 || !strings.Contains(out, "merge-p.a-a1") {
		t.Fatal(out)
	}
}

func TestDaemonNoResultBlocks(t *testing.T) {
	daemonSetup(t, "AUTO")
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	i, j := strings.Index(string(cfg), "command: "), strings.Index(string(cfg), ", env_allow")
	_ = os.WriteFile(".factory/efk.yaml", []byte(string(cfg[:i])+`command: "true"`+string(cfg[j:])), 0o644)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	gitT(t, "push", "-q", "origin", "main")
	// The first NO_RESULT is retried automatically once; the second blocks.
	if c, out, e := run(t, nil, "daemon", "--once"); c != 0 || !strings.Contains(out, `"status":"queued"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if c, out, e := run(t, nil, "daemon", "--once"); c != 0 || !strings.Contains(out, `"status":"blocked"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusBlocked || tk.LastError != "NO_RESULT" {
		t.Fatalf("%+v", tk)
	}
}

func TestDaemonSingleInstance(t *testing.T) {
	daemonSetup(t, "AUTO")
	_ = os.MkdirAll(filepath.Join(".factory", "locks"), 0o755)
	l, err := lock.Acquire(context.Background(), filepath.Join(".factory", "locks", "daemon.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Release() }()
	if c, _, e := run(t, nil, "daemon", "--once"); c == 0 || !strings.Contains(e, "DAEMON_RUNNING") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestDaemonServiceInstall(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("HOME", t.TempDir())
	_ = os.MkdirAll(".factory", 0o755)
	_ = os.WriteFile(".factory/efk.yaml", []byte("roles: {}\n"), 0o644)
	var calls []string
	old, oldOS := serviceRunner, serviceOS
	defer func() { serviceRunner, serviceOS = old, oldOS }()
	serviceRunner = func(n string, a ...string) error { calls = append(calls, n+" "+strings.Join(a, " ")); return nil }
	Register("daemon", Daemon(effect.NewRegistry()))
	for _, goos := range []string{"darwin", "linux"} {
		serviceOS, calls = goos, nil
		c, out, e := run(t, nil, "daemon", "install")
		if c != 0 {
			t.Fatalf("%s: %s", goos, e)
		}
		var file string
		if goos == "darwin" {
			file = filepath.Join(os.Getenv("HOME"), "Library", "LaunchAgents")
		} else {
			file = filepath.Join(os.Getenv("HOME"), ".config", "systemd", "user")
		}
		ents, _ := os.ReadDir(file)
		if len(ents) != 1 || !strings.Contains(out, ents[0].Name()) {
			t.Fatalf("%s %v", out, ents)
		}
		body, _ := os.ReadFile(filepath.Join(file, ents[0].Name()))
		if !strings.Contains(string(body), "daemon") || strings.Contains(string(body), "TOKEN") {
			t.Fatal(string(body))
		}
		if c, _, _ := run(t, nil, "daemon", "uninstall"); c != 0 {
			t.Fatal("uninstall")
		}
		if ents, _ := os.ReadDir(file); len(ents) != 0 || len(calls) < 2 {
			t.Fatal(ents, calls)
		}
	}
	serviceOS = "plan9"
	if c, _, e := run(t, nil, "daemon", "install"); c == 0 || !strings.Contains(e, "SERVICE_UNSUPPORTED") {
		t.Fatal(e)
	}
}

// floorDaemon builds one daemon instance the way the Daemon verb does, logging to buf.
func floorDaemon(t *testing.T, reg *effect.Registry, buf *bytes.Buffer) *daemon {
	t.Helper()
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, checks: []policy.Check{sdlc.PRGates{}}, out: buf,
		timeout: time.Minute, skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	waitRuns(t, d)
	return d
}

// dropFetchSkip removes the one checkout_sync_skipped (fetch_failed) line a release now leaves in
// these tests (their origin has no main branch) and fails on any other checkout_* line. It also
// drops worktree_reclaimed: the release leaves a clean released worktree the same tick reclaims.
func dropFetchSkip(t *testing.T, lines []map[string]any) []map[string]any {
	t.Helper()
	var rest []map[string]any
	n := 0
	for _, l := range lines {
		if step, _ := l["step"].(string); step == "worktree_reclaimed" {
			continue
		} else if strings.HasPrefix(step, "checkout_") {
			if step != "checkout_sync_skipped" || l["reason"] != "fetch_failed" {
				t.Fatalf("unexpected checkout line: %v", l)
			}
			n++
			continue
		}
		rest = append(rest, l)
	}
	if n != 1 {
		t.Fatalf("want one checkout_sync_skipped fetch_failed line, got %d in %v", n, lines)
	}
	return rest
}

// tickLines runs one tick of d and returns the log lines it wrote.
func tickLines(t *testing.T, d *daemon, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	buf.Reset()
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	return logLines(t, buf.String())
}

// onlyWaiting fails unless lines is exactly one `waiting` line for p.a naming effect:<id>.
func onlyWaiting(t *testing.T, lines []map[string]any, id string) {
	t.Helper()
	if len(lines) != 1 || lines[0]["step"] != "waiting" || lines[0]["task_id"] != "p.a" {
		t.Fatalf("want one waiting line: %v", lines)
	}
	if on, _ := lines[0]["waiting_on"].([]any); len(on) != 1 || on[0] != "effect:"+id {
		t.Fatalf("waiting_on: %v", lines[0])
	}
}

func notSkipped(t *testing.T, d *daemon) {
	t.Helper()
	if s := d.skip["p.a"]; s != "" {
		t.Fatalf("task skipped: %q", s)
	}
}

// AC5: one daemon instance proposes the merge on tick 1 and logs one `waiting` line (no failed
// release), stays quiet with no GitHub call on tick 2, and merges on the first tick after the
// human's approval. The task is never skipped.
func TestDaemonWaitsForMergeApproval(t *testing.T) {
	reg, rec := floorRig(t, "REVIEWED", "REVIEWED")
	var buf bytes.Buffer
	d := floorDaemon(t, reg, &buf)
	onlyWaiting(t, tickLines(t, d, &buf), mergeA1)
	notSkipped(t, d)
	if ef := floorEffect(t, mergeA1); ef.Status != board.EffectProposed || !ef.RequiresHuman {
		t.Fatalf("%+v", ef)
	}
	before := ghLog(t, rec)
	if lines := tickLines(t, d, &buf); len(lines) != 0 {
		t.Fatalf("tick 2 logged %v", lines)
	}
	if ghLog(t, rec) != before {
		t.Fatalf("tick 2 called gh: %s", strings.TrimPrefix(ghLog(t, rec), before))
	}
	notSkipped(t, d)
	// A restarted daemon logs the wait again, still without calling gh.
	var buf2 bytes.Buffer
	onlyWaiting(t, tickLines(t, floorDaemon(t, reg, &buf2), &buf2), mergeA1)
	if ghLog(t, rec) != before {
		t.Fatal("a restarted daemon called gh while waiting")
	}
	approveEffect(t, mergeA1)
	lines := dropFetchSkip(t, tickLines(t, d, &buf))
	if len(lines) != 1 || lines[0]["step"] != "release" || lines[0]["error"] != nil {
		t.Fatalf("tick 3: %v", lines)
	}
	if !strings.Contains(ghLog(t, rec), ghMerge1) || task(t, "p.a").Status != board.StatusReleased {
		t.Fatalf("not merged: %+v %s", task(t, "p.a"), ghLog(t, rec))
	}
	notSkipped(t, d)
}

// AC5: CHECKS_PENDING keeps today's handling: a release line on every tick, never skipped.
func TestDaemonChecksPendingLoggedEachTick(t *testing.T) {
	reg, _ := floorRig(t, "REVIEWED", "AUTO")
	fakeGHBin(t, checksPendingGH)
	var buf bytes.Buffer
	d := floorDaemon(t, reg, &buf)
	for i := 0; i < 3; i++ {
		lines := tickLines(t, d, &buf)
		if len(lines) != 1 || lines[0]["step"] != "release" || lines[0]["error_code"] != "CHECKS_PENDING" {
			t.Fatalf("tick %d: %v", i+1, lines)
		}
		notSkipped(t, d)
	}
	if tk := task(t, "p.a"); tk.Status != board.StatusVerifiedPass {
		t.Fatalf("%+v", tk)
	}
}

// AC5: a proposed merge whose params blob is gone fails closed: the tick waits, gh is not called.
func TestDaemonWaitsOnUnreadableMergeParams(t *testing.T) {
	reg, _ := floorRig(t, "REVIEWED", "AUTO")
	fakeGHBin(t, checksPendingGH)
	if c, _, e := releaseTask(t); c == 0 || !strings.Contains(e, "CHECKS_PENDING") {
		t.Fatalf("%d %s", c, e)
	}
	ef := floorEffect(t, mergeA1)
	if ef.NeedsYes {
		t.Fatalf("%+v", ef)
	}
	if err := os.Remove(filepath.Join(".factory", "blobs", "sha256", ef.ParamsSHA256)); err != nil {
		t.Fatal(err)
	}
	rec := fakeGHBin(t, floorGH)
	var buf bytes.Buffer
	d := floorDaemon(t, reg, &buf)
	onlyWaiting(t, tickLines(t, d, &buf), mergeA1)
	if l := ghLog(t, rec); l != "" {
		t.Fatalf("gh called: %s", l)
	}
	notSkipped(t, d)
}

// Revision 5: a daemon tick in a fresh process (reg.Blobs never bound) reads params from the
// factory's blobs: a proposed merge that needs no yes is released, not waited on.
func TestDaemonFreshRegistryReleasesMergeWithoutYes(t *testing.T) {
	floorRig(t, "AUTO", "")
	fakeGHBin(t, checksPendingGH)
	if c, _, e := releaseTask(t); c == 0 || !strings.Contains(e, "CHECKS_PENDING") {
		t.Fatalf("%d %s", c, e)
	}
	rec := fakeGHBin(t, floorGH)
	fresh := effect.NewRegistry()
	if err := sdlc.Register(fresh, nil); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	d := floorDaemon(t, fresh, &buf)
	lines := dropFetchSkip(t, tickLines(t, d, &buf))
	if len(lines) != 1 || lines[0]["step"] != "release" || lines[0]["error"] != nil {
		t.Fatalf("%v", lines)
	}
	if !strings.Contains(ghLog(t, rec), ghMerge1) || task(t, "p.a").Status != board.StatusReleased {
		t.Fatalf("not released: %+v %s", task(t, "p.a"), ghLog(t, rec))
	}
}

// Revision 5: a gh.pr_create floor waits the same way, on the PR effect release proposes first.
func TestDaemonWaitsForPRCreateApproval(t *testing.T) {
	reg, rec := floorRig(t, "REVIEWED", "")
	cfg, _ := os.ReadFile(".factory/efk.yaml")
	if !strings.Contains(string(cfg), "gh.pr_create: {enabled: true}") {
		t.Fatal(string(cfg))
	}
	_ = os.WriteFile(".factory/efk.yaml", []byte(strings.Replace(string(cfg), "gh.pr_create: {enabled: true}", "gh.pr_create: {enabled: true, tier: REVIEWED}", 1)), 0o644)
	if c, _, e := run(t, human, "apply", "--confirm", token(t, "config"), "--quote", "apply it"); c != 0 {
		t.Fatal(e)
	}
	const pr = "pr-p.a-a1"
	var buf bytes.Buffer
	d := floorDaemon(t, reg, &buf)
	onlyWaiting(t, tickLines(t, d, &buf), pr)
	if strings.Contains(ghLog(t, rec), "pr\ncreate\n") {
		t.Fatal("PR opened without a yes")
	}
	before := ghLog(t, rec)
	if lines := tickLines(t, d, &buf); len(lines) != 0 || ghLog(t, rec) != before {
		t.Fatalf("tick 2: %v", lines)
	}
	approveEffect(t, pr)
	if lines := dropFetchSkip(t, tickLines(t, d, &buf)); len(lines) != 1 || lines[0]["step"] != "release" || lines[0]["error"] != nil {
		t.Fatalf("tick 3: %v", lines)
	}
	if l := ghLog(t, rec); !strings.Contains(l, "pr\ncreate\n") || !strings.Contains(l, ghMerge1) || task(t, "p.a").Status != board.StatusReleased {
		t.Fatalf("%+v %s", task(t, "p.a"), l)
	}
	notSkipped(t, d)
}

// Revision 5: APPROVAL_REQUIRED with nothing proposed that waits for a yes keeps today's
// handling: the release line is logged and the task is skipped.
func TestDaemonApprovalRequiredWithoutWaitingEffectSkips(t *testing.T) {
	reg, _ := floorRig(t, "REVIEWED", "")
	var buf bytes.Buffer
	d := floorDaemon(t, reg, &buf)
	calls := 0
	d.release = func([]string, io.Writer, io.Writer) error {
		calls++
		return efkerr.New("APPROVAL_REQUIRED", "stub: nothing proposed")
	}
	lines := tickLines(t, d, &buf)
	if len(lines) != 1 || lines[0]["step"] != "release" || lines[0]["error_code"] != "APPROVAL_REQUIRED" {
		t.Fatalf("%v", lines)
	}
	tk := task(t, "p.a")
	if d.skip["p.a"] != skipKey(tk.Status, tk.Attempt) {
		t.Fatalf("not skipped: %v", d.skip)
	}
	if lines := tickLines(t, d, &buf); len(lines) != 0 || calls != 1 {
		t.Fatalf("skipped task ran again: %d %v", calls, lines)
	}
}

// reclaimDaemon is a code-mode daemon over a fresh repo with an origin remote, for the worktree
// reclaim pass. Its log lines go to the returned buffer.
func reclaimDaemon(t *testing.T) (*daemon, *bytes.Buffer) {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
	remote := t.TempDir()
	gitT(t, "init", "-q", "--bare", remote)
	gitT(t, "remote", "add", "origin", remote)
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	var logs bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &logs, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	waitRuns(t, d)
	return d, &logs
}

// reclaimWorktree adds .worktrees/<id> on branch efk/<id> and returns its path.
func reclaimWorktree(t *testing.T, id string) string {
	t.Helper()
	ws, _ := filepath.Abs(filepath.Join(".worktrees", id))
	gitT(t, "worktree", "add", "-q", "-B", "efk/"+id, ws, "HEAD")
	return ws
}

func cancelledTask(t *testing.T, id string) {
	t.Helper()
	queue(t, id)
	if c, _, e := run(t, nil, "cancel", id); c != 0 || task(t, id).Status != board.StatusCancelled {
		t.Fatal(c, e)
	}
}

func reclaimLogged(logs *bytes.Buffer, step, reason string) int {
	n := 0
	for _, l := range strings.Split(logs.String(), "\n") {
		if strings.Contains(l, `"step":"`+step+`"`) && (reason == "" || strings.Contains(l, `"reason":"`+reason+`"`)) {
			n++
		}
	}
	return n
}

func TestDaemonTickReclaimsCleanReleasedWorktree(t *testing.T) {
	d, logs := reclaimDaemon(t)
	releasedDep(t, "p.a", "main")
	ws := reclaimWorktree(t, "p.a")
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(ws); !os.IsNotExist(err) {
		t.Fatalf("worktree still there: %v", err)
	}
	if gitT(t, "rev-parse", "--verify", "efk/p.a") == "" || strings.Contains(gitT(t, "worktree", "list"), "p.a") {
		t.Fatal("branch must remain and the worktree must be pruned")
	}
	if reclaimLogged(logs, "worktree_reclaimed", "") != 1 {
		t.Fatal(logs.String())
	}
}

func TestReclaimCancelledPushedOrCleanWorktree(t *testing.T) {
	d, logs := reclaimDaemon(t)
	cancelledTask(t, "p.a")
	cancelledTask(t, "p.b")
	a, b := reclaimWorktree(t, "p.a"), reclaimWorktree(t, "p.b")
	// p.b carries a commit that is on the remote: 0 unpushed.
	_ = os.WriteFile(filepath.Join(b, "x.txt"), []byte("x"), 0o644)
	gitT(t, "-C", b, "add", "-A")
	gitT(t, "-C", b, "commit", "-qm", "x")
	gitT(t, "push", "-q", "origin", "efk/p.b")
	d.reclaimWorktrees(context.Background())
	for _, ws := range []string{a, b} {
		if _, err := os.Stat(ws); !os.IsNotExist(err) {
			t.Fatalf("%s kept: %v", ws, err)
		}
	}
	if reclaimLogged(logs, "worktree_reclaimed", "") != 2 {
		t.Fatal(logs.String())
	}
}

func TestReclaimKeepsDirtyCancelledWorktree(t *testing.T) {
	for name, dirty := range map[string]func(ws string){
		"untracked": func(ws string) { _ = os.WriteFile(filepath.Join(ws, "new.txt"), []byte("n"), 0o644) },
		"modified": func(ws string) {
			_ = os.WriteFile(filepath.Join(ws, ".gitignore"), []byte("changed\n"), 0o644)
		},
	} {
		t.Run(name, func(t *testing.T) {
			d, logs := reclaimDaemon(t)
			cancelledTask(t, "p.a")
			ws := reclaimWorktree(t, "p.a")
			dirty(ws)
			d.reclaimWorktrees(context.Background())
			d.reclaimWorktrees(context.Background())
			if _, err := os.Stat(ws); err != nil {
				t.Fatalf("dirty worktree removed: %v", err)
			}
			if n := reclaimLogged(logs, "worktree_reclaim_skipped", "dirty"); n != 1 {
				t.Fatalf("want one dirty skip line, got %d: %s", n, logs.String())
			}
		})
	}
}

func TestReclaimKeepsCancelledWorktreeWithUnpushedCommits(t *testing.T) {
	d, logs := reclaimDaemon(t)
	cancelledTask(t, "p.a")
	ws := reclaimWorktree(t, "p.a")
	_ = os.WriteFile(filepath.Join(ws, "x.txt"), []byte("x"), 0o644)
	gitT(t, "-C", ws, "add", "-A")
	gitT(t, "-C", ws, "commit", "-qm", "local only")
	d.reclaimWorktrees(context.Background())
	d.reclaimWorktrees(context.Background())
	if _, err := os.Stat(ws); err != nil {
		t.Fatalf("worktree with unpushed commits removed: %v", err)
	}
	if n := reclaimLogged(logs, "worktree_reclaim_skipped", "unpushed"); n != 1 {
		t.Fatalf("want one unpushed skip line, got %d: %s", n, logs.String())
	}
}

func TestReclaimKeepsActivePendingAndBusyWorktrees(t *testing.T) {
	d, logs := reclaimDaemon(t)
	queue(t, "act.a")
	releasedDep(t, "pend.a", "main")
	releasedDep(t, "busy.a", "main")
	emitT(t, em("effect_proposed", eventlog.EffectData{EffectID: "x-pend.a", Kind: "gh.pr_create", TaskRef: eventlog.TaskRef{TaskID: "pend.a"}}))
	d.busy["busy.a"] = 1
	var wss []string
	for _, id := range []string{"act.a", "pend.a", "busy.a", "unknown"} {
		wss = append(wss, reclaimWorktree(t, id))
	}
	d.reclaimWorktrees(context.Background())
	for _, ws := range wss {
		if _, err := os.Stat(ws); err != nil {
			t.Fatalf("%s removed: %v", ws, err)
		}
	}
	if reclaimLogged(logs, "worktree_reclaimed", "") != 0 {
		t.Fatal(logs.String())
	}
	// Once the effect executes and the worker is gone, the worktree is reclaimed.
	emitT(t, em("effect_executed", eventlog.EffectData{EffectID: "x-pend.a", Kind: "gh.pr_create", TaskRef: eventlog.TaskRef{TaskID: "pend.a"}}))
	delete(d.busy, "busy.a")
	d.reclaimWorktrees(context.Background())
	for _, ws := range wss[1:3] {
		if _, err := os.Stat(ws); !os.IsNotExist(err) {
			t.Fatalf("%s kept: %v", ws, err)
		}
	}
}

func TestReclaimIgnoresSymlinkedWorktreesDir(t *testing.T) {
	d, logs := reclaimDaemon(t)
	releasedDep(t, "p.a", "main")
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "p.a"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, ".worktrees"); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	d.reclaimWorktrees(context.Background())
	if _, err := os.Stat(filepath.Join(outside, "p.a")); err != nil || logs.Len() != 0 {
		t.Fatalf("symlinked .worktrees was followed: %v %s", err, logs.String())
	}
}

func TestReclaimFolderModeNeverRunsGit(t *testing.T) {
	_, git := folderFactory(t, folderWorker, "true", "")
	tk := addWorkflowTask(t, "f1", "")
	for i := 0; i < 4; i++ {
		daemonOnce(t)
	}
	if got := task(t, tk).Status; got != board.StatusVerifiedPass {
		t.Fatalf("status %s", got)
	}
	_ = os.MkdirAll(filepath.Join(".worktrees", tk), 0o755)
	before := outputsListing(t)
	daemonOnce(t)
	if n := git.n(); n != 0 {
		t.Fatalf("%d git calls: %v", n, git.list())
	}
	if _, err := os.Stat(filepath.Join(".worktrees", tk)); err != nil || before != outputsListing(t) {
		t.Fatalf("folder mode touched files: %v", err)
	}
}

func outputsListing(t *testing.T) string {
	t.Helper()
	var s []string
	_ = filepath.WalkDir("outputs", func(p string, _ os.DirEntry, _ error) error { s = append(s, p); return nil })
	return strings.Join(s, "\n")
}

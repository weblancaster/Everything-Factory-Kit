package cli

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
)

// hydrateSetup is daemonSetup plus an applied worktree block, a gitignored cache/ and the given
// files (path → body, relative to the repo root). It records every git call the daemon makes.
func hydrateSetup(t *testing.T, worktreeYAML string, files map[string]string) *[]string {
	t.Helper()
	daemonSetup(t, "AUTO")
	if worktreeYAML != "" {
		cfg, _ := os.ReadFile(".factory/efk.yaml")
		if err := os.WriteFile(".factory/efk.yaml", append(cfg, []byte(worktreeYAML)...), 0o644); err != nil {
			t.Fatal(err)
		}
		if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
			t.Fatal(e)
		}
	}
	_ = os.WriteFile(".gitignore", []byte(".factory/\n.worktrees/\ncache/\nsecrets/\n"), 0o644)
	commitAll(t)
	gitT(t, "push", "-q", "origin", "main")
	for p, body := range files {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var mu sync.Mutex
	var calls []string
	old := gitRun
	gitRun = func(name string, args ...string) ([]byte, error) {
		mu.Lock()
		calls = append(calls, strings.Join(args, " "))
		mu.Unlock()
		return old(name, args...)
	}
	t.Cleanup(func() { gitRun = old })
	return &calls
}

func hydrateNoForce(t *testing.T, calls *[]string) {
	t.Helper()
	removes := 0
	for _, c := range *calls {
		if strings.Contains(c, "--force") || strings.Contains(c, " -f ") || strings.HasSuffix(c, " -f") {
			t.Fatalf("a git call forces something: %q", c)
		}
		if strings.Contains(c, "worktree remove") {
			removes++
		}
	}
	_ = removes
}

func hydrateListed(t *testing.T, id string) bool {
	t.Helper()
	return strings.Contains(gitT(t, "worktree", "list", "--porcelain"), filepath.Join(".worktrees", id))
}

func hydrateDaemonOnce(t *testing.T) {
	t.Helper()
	_, _, _ = run(t, nil, "daemon", "--once")
}

func TestHydrationCopiesPrivatelyAndRunsSetup(t *testing.T) {
	calls := hydrateSetup(t, "worktree:\n  copy_ignored: [cache]\n  setup: 'test -f cache/a.txt && echo built > cache/built.txt'\n",
		map[string]string{"cache/a.txt": "A", "cache/sub/b.txt": "B"})
	hydrateDaemonOnce(t)
	if tk := task(t, "p.a"); tk.Status == board.StatusBlockedHuman || tk.Status == board.StatusQueued {
		t.Fatalf("task not claimed: %+v", tk)
	}
	ws := filepath.Join(".worktrees", "p.a")
	for p, want := range map[string]string{"cache/a.txt": "A", "cache/sub/b.txt": "B", "cache/built.txt": "built\n"} {
		if b, err := os.ReadFile(filepath.Join(ws, p)); err != nil || string(b) != want {
			t.Fatalf("%s: %q %v", p, b, err)
		}
	}
	// Private: editing the copy leaves the primary checkout alone, and it is not a link.
	if err := os.WriteFile(filepath.Join(ws, "cache/a.txt"), []byte("changed"), 0o644); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile("cache/a.txt"); string(b) != "A" {
		t.Fatalf("primary checkout changed: %q", b)
	}
	if _, err := os.Readlink(filepath.Join(ws, "cache")); err == nil {
		t.Fatal("cache is a symlink")
	}
	if _, err := os.Stat(filepath.Join(worktreeGitDir(ws), hydrationMarker)); err == nil {
		t.Fatal("marker left after a successful hydration")
	}
	if _, err := os.Stat("cache/built.txt"); err == nil {
		t.Fatal("setup ran in the primary checkout")
	}
	hydrateNoForce(t, calls)
}

func hydrateBlockedWith(t *testing.T, code string) board.Task {
	t.Helper()
	tk := task(t, "p.a")
	if tk.Status != board.StatusBlockedHuman || tk.LastError != code {
		t.Fatalf("want blocked_human %s: %+v", code, tk)
	}
	return tk
}

func TestHydrationSecretRefusedNestedAndAllowlisted(t *testing.T) {
	calls := hydrateSetup(t, "worktree:\n  copy_ignored: [secrets]\n", map[string]string{"secrets/config/.env": "S=1", "secrets/ok.txt": "ok"})
	hydrateDaemonOnce(t)
	tk := hydrateBlockedWith(t, "WORKTREE_SECRET_REFUSED")
	if !strings.Contains(tk.LastMessage, "secrets/config/.env") {
		t.Fatal(tk.LastMessage)
	}
	// A clean worktree is removed, without --force, and nothing is claimed.
	if _, err := os.Stat(filepath.Join(".worktrees", "p.a")); err == nil || hydrateListed(t, "p.a") {
		t.Fatal("failed worktree not removed")
	}
	hydrateNoForce(t, calls)
	if !strings.Contains(strings.Join(*calls, "\n"), "worktree remove") {
		t.Fatal("no worktree remove call")
	}
}

func TestHydrationSecretAllowedByPrefix(t *testing.T) {
	hydrateSetup(t, "worktree:\n  copy_ignored: [secrets]\n  allow_secret_copies: [secrets/config]\n", map[string]string{"secrets/config/.env": "S=1"})
	hydrateDaemonOnce(t)
	if b, err := os.ReadFile(filepath.Join(".worktrees", "p.a", "secrets/config/.env")); err != nil || string(b) != "S=1" {
		t.Fatalf("%q %v", b, err)
	}
	if tk := task(t, "p.a"); tk.Status == board.StatusBlockedHuman {
		t.Fatalf("%+v", tk)
	}
}

func TestHydrationNotIgnoredAndMissingFailClosed(t *testing.T) {
	for _, e := range []string{"tracked", "nowhere"} {
		hydrateSetup(t, "worktree:\n  copy_ignored: ["+e+"]\n", map[string]string{"tracked/x": "x"})
		hydrateDaemonOnce(t)
		hydrateBlockedWith(t, "WORKTREE_HYDRATION_FAILED")
	}
}

func TestHydrationEscapingSymlinkRefused(t *testing.T) {
	hydrateSetup(t, "worktree:\n  copy_ignored: [cache]\n", map[string]string{"cache/a": "a"})
	if err := os.Symlink("/etc/hostname", "cache/out"); err != nil {
		t.Fatal(err)
	}
	hydrateDaemonOnce(t)
	tk := hydrateBlockedWith(t, "WORKTREE_HYDRATION_FAILED")
	if !strings.Contains(tk.LastMessage, "cache/out") {
		t.Fatal(tk.LastMessage)
	}
}

func TestHydrationFailedSetupCleanWorktreeRemoved(t *testing.T) {
	calls := hydrateSetup(t, "worktree:\n  copy_ignored: [cache]\n  setup: 'echo boom; echo x > cache/partial; exit 3'\n", map[string]string{"cache/a": "a"})
	hydrateDaemonOnce(t)
	tk := hydrateBlockedWith(t, "WORKTREE_HYDRATION_FAILED")
	if !strings.Contains(tk.LastMessage, "exited 3") || !strings.Contains(tk.LastMessage, "boom") {
		t.Fatal(tk.LastMessage)
	}
	// Only ignored files changed: git removes the worktree without --force.
	if _, err := os.Stat(filepath.Join(".worktrees", "p.a")); err == nil || hydrateListed(t, "p.a") {
		t.Fatal("clean failed worktree was not removed")
	}
	hydrateNoForce(t, calls)
	if b, _ := os.ReadFile(filepath.Join(".factory", "worktree-setup", "p.a.log")); !strings.Contains(string(b), "boom") {
		t.Fatalf("setup log: %q", b)
	}
}

func TestHydrationFailedSetupDirtyWorktreeStaysWithMarker(t *testing.T) {
	calls := hydrateSetup(t, "worktree:\n  copy_ignored: [cache]\n  setup: 'echo stray > untracked.txt; exit 1'\n", map[string]string{"cache/a": "a"})
	hydrateDaemonOnce(t)
	tk := hydrateBlockedWith(t, "WORKTREE_HYDRATION_FAILED")
	ws, _ := filepath.Abs(filepath.Join(".worktrees", "p.a"))
	if !strings.Contains(tk.LastMessage, ws) {
		t.Fatalf("message lacks %s: %s", ws, tk.LastMessage)
	}
	// git refused to remove it (an untracked file) and nothing forced it.
	if _, err := os.Stat(filepath.Join(ws, "untracked.txt")); err != nil {
		t.Fatalf("dirty worktree was not left in place: %v", err)
	}
	marker := filepath.Join(worktreeGitDir(ws), hydrationMarker)
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("marker missing: %v", err)
	}
	hydrateNoForce(t, calls)

	// Reuse is refused: the unhydrated leftover is never handed to a worker.
	if c, _, e := run(t, nil, "unblock", "p.a"); c != 0 {
		t.Fatal(e)
	}
	hydrateDaemonOnce(t)
	tk = hydrateBlockedWith(t, "WORKTREE_HYDRATION_FAILED")
	if !strings.Contains(tk.LastMessage, ws) || !strings.Contains(tk.LastMessage, "unfinished hydration marker") {
		t.Fatal(tk.LastMessage)
	}
	hydrateNoForce(t, calls)
	if tk.Workspace != "" {
		t.Fatalf("a worker ran in the leftover: %+v", tk)
	}
}

func TestHydrationNoConfigTouchesNothing(t *testing.T) {
	calls := hydrateSetup(t, "", map[string]string{"cache/a": "a"})
	hydrateDaemonOnce(t)
	if _, err := os.Stat(filepath.Join(".worktrees", "p.a", "cache")); err == nil {
		t.Fatal("copied without worktree.copy_ignored")
	}
	for _, c := range *calls {
		if strings.Contains(c, "check-ignore") || strings.Contains(c, "absolute-git-dir") {
			t.Fatalf("hydration git call without config: %s", c)
		}
	}
}

func TestHydrationDigest(t *testing.T) {
	w := config.Worktree{CopyIgnored: []string{"cache"}, Setup: "make deps"}
	if hydrationDigest(config.Worktree{}, t.TempDir()) != "" || hydrationDigest(config.Worktree{AllowSecretCopies: []string{"x"}}, t.TempDir()) != "" {
		t.Fatal("digest set without copy_ignored or setup")
	}
	task, base := t.TempDir(), t.TempDir()
	put := func(dir, p, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, p)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, p), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	put(task, "cache/a", "1")
	put(task, "other/x", "x")
	d1 := hydrationDigest(w, task)
	if d1 == "" || d1 != hydrationDigest(w, task) {
		t.Fatal("digest unstable")
	}
	// The baseline lacks the copied paths: a different, deterministic digest.
	if b := hydrationDigest(w, base); b == "" || b == d1 || b != hydrationDigest(w, base) {
		t.Fatalf("baseline %s vs task %s", b, d1)
	}
	put(task, "other/x", "changed elsewhere")
	if hydrationDigest(w, task) != d1 {
		t.Fatal("a file outside copy_ignored moved the digest")
	}
	put(task, "cache/a", "22") // size change
	d2 := hydrationDigest(w, task)
	if d2 == d1 {
		t.Fatal("changed size kept the digest")
	}
	past := time.Unix(1_000_000_000, 0)
	if err := os.Chtimes(filepath.Join(task, "cache/a"), past, past); err != nil {
		t.Fatal(err)
	}
	if hydrationDigest(w, task) == d2 {
		t.Fatal("changed mtime kept the digest")
	}
	put(task, "cache/new/b", "n")
	d3 := hydrationDigest(w, task)
	w2 := w
	w2.Setup = "make other"
	w3 := config.Worktree{CopyIgnored: []string{"cache", "more"}, Setup: w.Setup}
	if hydrationDigest(w2, task) == d3 || hydrationDigest(w3, task) == d3 {
		t.Fatal("configured strings are not in the digest")
	}
	// setup alone is enough.
	if hydrationDigest(config.Worktree{Setup: "x"}, base) == "" {
		t.Fatal("setup alone gave no digest")
	}
}

func TestHydrationDigestKeysGateCache(t *testing.T) {
	w := config.Worktree{CopyIgnored: []string{"cache"}}
	task, base := t.TempDir(), t.TempDir()
	_ = os.MkdirAll(filepath.Join(task, "cache"), 0o755)
	_ = os.WriteFile(filepath.Join(task, "cache/a"), []byte("1"), 0o644)
	key := func(dir string) string {
		c := &gate.Cache{Tree: "T", Fingerprint: "fp", HydrationDigest: hydrationDigest(w, dir)}
		return c.Key("test", "cmd", []string{"A=1"})
	}
	if key(task) == key(base) {
		t.Fatal("baseline and task share a cache key")
	}
	k1 := key(task)
	_ = os.WriteFile(filepath.Join(task, "cache/a"), []byte("11"), 0o644)
	if key(task) == k1 {
		t.Fatal("a changed copied file kept the cache key")
	}
}

// verifyHydrationSetup is workSetup with gates.cache on, a copied cache/ in the workspace and a
// counting gate a plus a gate b that fails until ok exists.
func verifyHydrationSetup(t *testing.T, gates string) (counter, ok string) {
	t.Helper()
	tmp := t.TempDir()
	counter, ok = filepath.Join(tmp, "n"), filepath.Join(tmp, "ok")
	workSetup(t, "gates:\n  cache: \"on\"\n  fingerprint: \"echo tc1\"\n  commands:\n"+strings.ReplaceAll(gates, "COUNTER", counter)+"    b: 'test -f "+ok+"'\n"+
		"worktree:\n  copy_ignored: [cache]\n")
	_ = os.WriteFile(".gitignore", []byte(".factory/\ncache/\n"), 0o644)
	commitAll(t)
	_ = os.MkdirAll("cache", 0o755)
	_ = os.WriteFile("cache/a.txt", []byte("1"), 0o644)
	return counter, ok
}

func hydrateGateRuns(t *testing.T, counter string) int {
	t.Helper()
	b, _ := os.ReadFile(counter)
	return len(b) / 2
}

func hydrateReverify(t *testing.T, ok string) {
	t.Helper()
	_ = os.WriteFile(ok, nil, 0o644)
	if c, _, e := run(t, nil, "requeue", "t1"); c != 0 {
		t.Fatal(e)
	}
	seedReclaim(t, "tok-2")
	submitted(t, "tok-2", "r2")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

func hydrateFirstVerify(t *testing.T) {
	t.Helper()
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedFail {
		t.Fatalf("%d %s %s", c, out, e)
	}
}

func TestVerifyCacheReusedWhenCopiedFilesUnchanged(t *testing.T) {
	counter, ok := verifyHydrationSetup(t, "    a: 'echo x >> COUNTER'\n")
	hydrateFirstVerify(t)
	hydrateReverify(t, ok)
	if d := lastData(t, "verified_pass"); d.GateCached["a"] != "r1" {
		t.Fatalf("not answered from cache: %+v", d)
	}
	if n := hydrateGateRuns(t, counter); n != 1 {
		t.Fatalf("gate ran %d times", n)
	}
}

func TestVerifyCacheInvalidatedWhenCopiedFileChanges(t *testing.T) {
	counter, ok := verifyHydrationSetup(t, "    a: 'echo x >> COUNTER'\n")
	hydrateFirstVerify(t)
	if err := os.WriteFile("cache/a.txt", []byte("changed contents"), 0o644); err != nil {
		t.Fatal(err)
	}
	hydrateReverify(t, ok)
	if d := lastData(t, "verified_pass"); len(d.GateCached) != 0 {
		t.Fatalf("answered from a stale cache: %+v", d)
	}
	if n := hydrateGateRuns(t, counter); n != 2 {
		t.Fatalf("gate ran %d times, want 2", n)
	}
}

// The baseline run and the task run digest their own directories: the baseline checkout lacks the
// copied files, the task worktree holds them.
func TestVerifyDigestIsPerRun(t *testing.T) {
	tmp := t.TempDir()
	workSetup(t, "gates:\n  cache: \"on\"\n  fingerprint: \"echo tc1\"\n  commands:\n    test: 'echo x >> "+filepath.Join(tmp, "n")+"'\nworktree:\n  copy_ignored: [cache]\n")
	_ = os.WriteFile(".gitignore", []byte(".factory/\ncache/\n"), 0o644)
	commitAll(t)
	_ = os.MkdirAll("cache", 0o755)
	_ = os.WriteFile("cache/a.txt", []byte("1"), 0o644)
	root, _ := os.Getwd()
	base := filepath.Join(t.TempDir(), "base")
	if out, err := exec.Command("git", "clone", "-q", ".", base).CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, out, e := run(t, nil, "verify", "t1", "--base-dir", base); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
		t.Fatalf("%d %s %s", c, out, e)
	}
	w := config.Worktree{CopyIgnored: []string{"cache"}}
	dBase, dTask := hydrationDigest(w, base), hydrationDigest(w, root)
	if dBase == dTask {
		t.Fatal("test setup: the baseline holds the copied files too")
	}
	tree := gitT(t, "rev-parse", "--verify", "HEAD^{tree}")
	key := func(digest, dir string) string {
		c := &gate.Cache{Tree: tree, Fingerprint: "tc1", HydrationDigest: digest}
		return c.Key("test", "echo x >> "+filepath.Join(tmp, "n"), append(gateEnv(), gateIdentity("t1", dir, root)...))
	}
	has := func(k string) bool {
		_, err := os.Stat(filepath.Join(".factory", "cache", "gates", k+".json"))
		return err == nil
	}
	if !has(key(dBase, base)) {
		t.Error("baseline run not cached under the baseline directory's digest")
	}
	if !has(key(dTask, root)) {
		t.Error("task run not cached under the task directory's digest")
	}
	if has(key(dTask, base)) || has(key(dBase, root)) {
		t.Error("a run was keyed with the other directory's digest")
	}
}

// worktree.setup under sandbox.mask_credentials runs through a mask prefix built for this checkout:
// GitCommonDir is set, so the mask binds the shared hooks dir read-only (a setup command cannot
// plant a hook that later runs unmasked).
func TestHydrationSetupMaskBindsGitCommonDir(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("credential masking is Linux-only (SANDBOX_UNAVAILABLE elsewhere)")
	}
	log := fakeBwrap(t, false)
	hydrateSetup(t, "worktree:\n  copy_ignored: [cache]\n  setup: 'echo masked=${EFK_TEST_MASKED:-0} > cache/setup.txt'\n"+maskOn,
		map[string]string{"cache/a.txt": "A"})
	hydrateDaemonOnce(t)
	if b, err := os.ReadFile(filepath.Join(".worktrees", "p.a", "cache", "setup.txt")); err != nil || string(b) != "masked=1\n" {
		t.Fatalf("setup did not run through the mask prefix: %q %v; task %+v; bwrap %q", b, err, task(t, "p.a"), bwrapCalls(log))
	}
	root, _ := filepath.Abs(".")
	hooks := filepath.Join(root, ".git", "hooks")
	want := "--ro-bind " + hooks + " " + hooks
	// The daemon also runs the worker masked; only the setup call (it writes cache/setup.txt) counts.
	for _, c := range bwrapCalls(log) {
		if strings.Contains(c, "cache/setup.txt") {
			if !strings.Contains(c, want) {
				t.Fatalf("setup's mask does not bind %s read-only (GitCommonDir unset?): %q", hooks, c)
			}
			return
		}
	}
	t.Fatalf("no bwrap call ran the setup command: %q", bwrapCalls(log))
}

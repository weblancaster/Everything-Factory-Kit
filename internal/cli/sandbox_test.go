package cli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker/masktest"
)

const maskOn = "sandbox:\n  mask_credentials: true\n"

// fakeBwrap puts a stand-in `bwrap` first on PATH and returns the file it logs each argv to.
// fail: it exits 1 like a host where bubblewrap cannot set up its namespaces, so MaskPrefix's
// real probe fails. Otherwise it runs what follows "--" with EFK_TEST_MASKED=1 added, so a
// process can tell it ran through the prefix.
func fakeBwrap(t *testing.T, fail bool) string {
	t.Helper()
	bin := t.TempDir()
	log := filepath.Join(bin, "bwrap.log")
	body := "#!/bin/sh\necho \"$*\" >> " + log + "\n"
	if fail {
		body += "echo 'bwrap: fake: cannot create the user namespace' >&2\nexit 1\n"
	} else {
		body += "while [ $# -gt 0 ]; do a=$1; shift; [ \"$a\" = -- ] && break; done\nEFK_TEST_MASKED=1 exec \"$@\"\n"
	}
	if err := os.WriteFile(filepath.Join(bin, "bwrap"), []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return log
}

func bwrapCalls(log string) []string {
	b, _ := os.ReadFile(log)
	if s := strings.TrimSpace(string(b)); s != "" {
		return strings.Split(s, "\n")
	}
	return nil
}

// sandboxFactory is an applied factory (cfg) in a fresh temp git repo with the work verbs registered.
func sandboxFactory(t *testing.T, cfg string) {
	t.Helper()
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	for v, f := range map[string]VerbFunc{"next": Next(reg), "pending": Pending(reg), "apply": Apply(reg), "config": Config(reg),
		"submit": Submit, "verify": Verify(reg), "board": Board} {
		Register(v, f)
	}
	if err := os.MkdirAll(".factory", 0o755); err != nil {
		t.Fatal(err)
	}
	writeCfg(t, cfg)
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	_ = os.WriteFile(".gitignore", []byte(".factory/\n"), 0o644)
	gitT(t, "init", "-q")
	commitAll(t)
}

func wantSandboxUnavailable(t *testing.T, c int, e string) {
	t.Helper()
	if c == 0 || errCode(e) != "SANDBOX_UNAVAILABLE" {
		t.Fatalf("exit %d: %s", c, e)
	}
	if runtime.GOOS == "linux" && !strings.Contains(e, "cannot create the user namespace") {
		t.Fatalf("the probe's stderr is not in the message: %s", e)
	}
}

// Masking on and unavailable: efk next fails before the claim, so no event is written, the task
// stays queued and no worker or run dir exists.
func TestSandboxNextFailsClosed(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "worker-ran")
	sandboxFactory(t, "roles:\n  engineer: {command: \"echo ran >> "+marker+"\"}\n"+maskOn)
	queue(t, "t1")
	log := fakeBwrap(t, true)
	before := len(events(t))
	c, _, e := run(t, nil, "next", "--role", "engineer")
	wantSandboxUnavailable(t, c, e)
	if got := eventTypes(t, before); len(got) != 0 {
		t.Fatalf("events written: %v", got)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusQueued || tk.RunID != "" {
		t.Fatalf("%+v", tk)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the worker ran")
	}
	if ents, _ := os.ReadDir(filepath.Join(".factory", "runs")); len(ents) != 0 {
		t.Fatalf("run dirs created: %v", ents)
	}
	if calls := bwrapCalls(log); runtime.GOOS == "linux" && (len(calls) != 1 || !strings.HasSuffix(calls[0], " -- true")) {
		t.Fatalf("want only the probe: %q", calls)
	}
}

// Masking on and unavailable: efk verify runs no gate (baseline or task) and records no verdict.
func TestSandboxVerifyFailsClosed(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "gate-ran")
	workSetup(t, "gates:\n  commands:\n    test: \"echo ran >> "+marker+"\"\n"+maskOn)
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	fakeBwrap(t, true)
	before := len(events(t))
	for _, args := range [][]string{{"verify", "t1"}, {"verify", "t1", "--base-dir", t.TempDir()}} {
		c, _, e := run(t, nil, args...)
		wantSandboxUnavailable(t, c, e)
	}
	if got := eventTypes(t, before); len(got) != 0 {
		t.Fatalf("events written: %v", got)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusSubmitted {
		t.Fatalf("%+v", tk)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("a gate ran")
	}
}

// Masking on and unavailable: efk improve run creates no shadow worktree and records no eval.
func TestSandboxImproveFailsClosed(t *testing.T) {
	improveSetup(t, maskOn)
	fakeBwrap(t, true)
	if c, _, e := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"PROMPT-GOOD"}`)); c != 0 {
		t.Fatal(e)
	}
	before := len(events(t))
	c, _, e := run(t, nil, "improve", "run")
	wantSandboxUnavailable(t, c, e)
	if got := eventTypes(t, before); len(got) != 0 {
		t.Fatalf("events written: %v", got)
	}
	if wt := gitT(t, "worktree", "list", "--porcelain"); strings.Count(wt, "worktree ") != 1 {
		t.Fatalf("shadow worktree created:\n%s", wt)
	}
	if m, _ := filepath.Glob(filepath.Join(".factory", "runs", "shadow-*")); len(m) != 0 {
		t.Fatalf("shadow run dirs: %v", m)
	}
}

// With the key off nothing goes through bwrap; once a human applies it, efk next probes once and
// runs the worker through the prefix.
func TestSandboxNextRunsWorkerMasked(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("credential masking is Linux-only")
	}
	marker := filepath.Join(t.TempDir(), "worker-ran")
	sandboxFactory(t, "roles:\n  engineer: {command: \"echo masked=${EFK_TEST_MASKED:-0} >> "+marker+"\"}\n")
	log := fakeBwrap(t, false)
	queue(t, "t1")
	if c, _, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatal(e)
	}
	if calls := bwrapCalls(log); len(calls) != 0 {
		t.Fatalf("masking off, bwrap called: %q", calls)
	}
	if c, _, e := run(t, nil, "config", "set", "sandbox.mask_credentials", "true"); c != 0 {
		t.Fatal(e)
	}
	queue(t, "t2")
	if c, _, e := run(t, nil, "next", "--role", "engineer"); c != 0 { // set but not applied: still off
		t.Fatal(e)
	}
	if calls := bwrapCalls(log); len(calls) != 0 {
		t.Fatalf("unapplied key, bwrap called: %q", calls)
	}
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	queue(t, "t3")
	c, out, e := run(t, nil, "next", "--role", "engineer")
	if c != 0 || !strings.Contains(out, `"task_id":"t3"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	b, _ := os.ReadFile(marker)
	if string(b) != "masked=0\nmasked=0\nmasked=1\n" {
		t.Fatalf("worker runs: %q", b)
	}
	calls := bwrapCalls(log)
	if len(calls) != 2 || !strings.HasSuffix(calls[0], " -- true") || !strings.Contains(calls[1], " -- /bin/sh -c echo masked=") {
		t.Fatalf("want probe then worker: %q", calls)
	}
	for _, c := range calls {
		if !strings.HasPrefix(c, "--die-with-parent --unshare-pid --bind / / --dev /dev --proc /proc ") || !strings.Contains(c, "--unsetenv SSH_AUTH_SOCK") {
			t.Fatalf("not the mask args: %q", c)
		}
	}
}

// With the key on, verify runs the baseline gates, the task gates and the gate fingerprint
// command through the prefix (one probe per verify).
func TestSandboxVerifyRunsGatesMasked(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("credential masking is Linux-only")
	}
	t.Run("baseline and task", func(t *testing.T) {
		marker := filepath.Join(t.TempDir(), "gates")
		workSetup(t, "gates:\n  commands:\n    test: \"echo gate=${EFK_TEST_MASKED:-0} >> "+marker+"\"\n"+maskOn)
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		log := fakeBwrap(t, false)
		if c, out, e := run(t, nil, "verify", "t1", "--base-dir", t.TempDir()); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
			t.Fatalf("%d %s %s", c, out, e)
		}
		if b, _ := os.ReadFile(marker); string(b) != "gate=1\ngate=1\n" {
			t.Fatalf("gate runs: %q", b)
		}
		if calls := bwrapCalls(log); len(calls) != 3 || !strings.HasSuffix(calls[0], " -- true") {
			t.Fatalf("want probe, baseline, task: %q", calls)
		}
	})
	t.Run("fingerprint", func(t *testing.T) {
		marker := filepath.Join(t.TempDir(), "gates")
		workSetup(t, "gates:\n  cache: \"on\"\n  fingerprint: \"echo fp=${EFK_TEST_MASKED:-0} | tee -a "+marker+"\"\n  commands:\n    test: \"echo gate=${EFK_TEST_MASKED:-0} >> "+marker+"\"\n"+maskOn)
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		log := fakeBwrap(t, false)
		if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
			t.Fatalf("%d %s %s", c, out, e)
		}
		if b, _ := os.ReadFile(marker); string(b) != "fp=1\ngate=1\n" {
			t.Fatalf("runs: %q", b)
		}
		if calls := bwrapCalls(log); len(calls) != 3 {
			t.Fatalf("want probe, fingerprint, gate: %q", calls)
		}
	})
}

// With the key on, every shadow worker, judge and shadow gate of efk improve run goes through the
// prefix, from one probe.
func TestSandboxImproveRunsShadowMasked(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("credential masking is Linux-only")
	}
	seen := filepath.Join(t.TempDir(), "seen")
	improveSetup(t, "    seen: \"echo gate=${EFK_TEST_MASKED:-0} >> "+seen+"\"\n"+maskOn)
	// Wrap the fake harnesses so each run logs whether it came through the prefix.
	wrap := t.TempDir()
	for _, n := range []string{"claude", "codex"} {
		orig, err := exec.LookPath(n)
		if err != nil {
			t.Fatal(err)
		}
		body := "#!/bin/sh\necho " + n + "=${EFK_TEST_MASKED:-0} >> " + seen + "\nexec " + orig + " \"$@\"\n"
		if err := os.WriteFile(filepath.Join(wrap, n), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", wrap+string(os.PathListSeparator)+os.Getenv("PATH"))
	log := fakeBwrap(t, false)
	if c, _, e := run(t, nil, "improve", "propose", writeSpec(t, `{"role":"engineer","prompt":"PROMPT-GOOD: add tests first."}`)); c != 0 {
		t.Fatal(e)
	}
	if c, out, e := run(t, nil, "improve", "run"); c != 0 {
		t.Fatalf("%s %s", out, e)
	}
	b, _ := os.ReadFile(seen)
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	count := map[string]int{}
	for _, l := range lines {
		k, v, _ := strings.Cut(l, "=")
		if v != "1" {
			t.Fatalf("%s ran without the prefix: %q", k, b)
		}
		count[k]++
	}
	// 3 replayed tasks: 2 shadow workers (claude) + their gate sets + 1 judge (codex) each.
	if count["claude"] != 6 || count["gate"] != 6 || count["codex"] != 3 {
		t.Fatalf("%v", count)
	}
	if calls := bwrapCalls(log); len(calls) == 0 || !strings.HasSuffix(calls[0], " -- true") || strings.Count(strings.Join(calls, "\n"), " -- true") != 1 {
		t.Fatalf("want exactly one probe first: %q", calls)
	}
}

// End to end on a host where bubblewrap runs: a masked efk next worker and a masked efk verify
// gate read none of the fixture credentials and see none of the masked variables. Skips (with
// the reason) elsewhere, unless EFK_REQUIRE_MASK_TESTS=1.
func TestMaskIntegrationNextAndVerify(t *testing.T) {
	fx := masktest.New(t, worker.MaskedEnv())
	masktest.PrefixOrSkip(t, func() ([]string, error) { return worker.MaskPrefix(worker.MaskOpts{}) })
	dir := t.TempDir()
	probe := filepath.Join(dir, "probe.sh")
	if err := os.WriteFile(probe, []byte(fx.Script()), 0o644); err != nil {
		t.Fatal(err)
	}
	// SSH_AUTH_SOCK and SSH_ASKPASS a role may allowlist; the mask unsets them anyway.
	// GIT_ASKPASS is reserved (ENV_ALLOW_RESERVED), so it is only set in efk's own env.
	for _, v := range []string{"SSH_AUTH_SOCK", "GIT_ASKPASS", "SSH_ASKPASS"} {
		t.Setenv(v, "x")
	}
	t.Run("next", func(t *testing.T) {
		sandboxFactory(t, "roles:\n  engineer: {command: \"/bin/sh "+probe+"\", env_allow: [PATH, HOME, SSH_AUTH_SOCK, SSH_ASKPASS]}\n"+maskOn)
		queue(t, "t1")
		c, out, e := run(t, nil, "next", "--role", "engineer")
		var res struct {
			RunID string `json:"run_id"`
			Code  int    `json:"code"`
		}
		if c != 0 || json.Unmarshal([]byte(out), &res) != nil || res.Code != 0 {
			t.Fatalf("%d %s %s", c, out, e)
		}
		b, err := os.ReadFile(filepath.Join(".factory", "runs", res.RunID, "worker.log"))
		if err != nil {
			t.Fatal(err)
		}
		fx.AssertMasked(t, masktest.Parse(string(b)))
	})
	t.Run("verify", func(t *testing.T) {
		gateOut := filepath.Join(dir, "gate-probe.txt")
		workSetup(t, "gates:\n  commands:\n    probe: \"/bin/sh "+probe+" > "+gateOut+"\"\n"+maskOn)
		seedClaim(t, "tok-1")
		submitted(t, "tok-1", "r1")
		if c, out, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status != board.StatusVerifiedPass {
			t.Fatalf("%d %s %s", c, out, e)
		}
		b, err := os.ReadFile(gateOut)
		if err != nil {
			t.Fatal(err)
		}
		fx.AssertMasked(t, masktest.Parse(string(b)))
	})
}

package cli

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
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

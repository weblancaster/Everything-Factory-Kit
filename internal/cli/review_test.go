package cli

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
)

// review #298-1: a relative PATH entry (repo-controlled) must never resolve the harness.
func TestResolveSkipsRelativePath(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	_ = os.MkdirAll("bin", 0o755)
	_ = os.WriteFile("bin/claude", []byte("#!/bin/sh\n"), 0o755)
	got := resolve([]string{"claude", "-p"}, []string{"PATH=bin:" + filepath.Join(dir, "nothing")})
	if got[0] != "claude" && !filepath.IsAbs(got[0]) || strings.HasPrefix(got[0], "bin") {
		t.Fatalf("resolved to repo file: %v", got)
	}
}

// review #298-5: a harness role without PATH and HOME allowlisted is refused before spawning.
func TestNextRequiresPathAndHome(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("next", Next(effect.NewRegistry()))
	applyCfg(t, effect.NewRegistry(), "roles:\n  engineer: {harness: pi, model: a/b, env_allow: [PATH]}\n")
	queue(t, "t1")
	if c, _, e := run(t, nil, "next", "--role", "engineer"); c == 0 || !strings.Contains(e, "WORKER_ENV_MISSING") {
		t.Fatalf("%d %s", c, e)
	}
}

// review #298-6: run/artifact dirs 0700, capsule 0600.
func TestRunDirPerms(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip()
	}
	t.Chdir(t.TempDir())
	Register("next", Next(effect.NewRegistry()))
	applyCfg(t, effect.NewRegistry(), "roles:\n  engineer: {command: \"true\"}\n")
	queue(t, "t1")
	if c, _, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatal(e)
	}
	for _, sub := range []string{"runs", "artifacts"} {
		ents, _ := os.ReadDir(filepath.Join(".factory", sub))
		for _, en := range ents {
			st, _ := os.Stat(filepath.Join(".factory", sub, en.Name()))
			if st.Mode().Perm() != 0o700 {
				t.Errorf("%s/%s %v", sub, en.Name(), st.Mode())
			}
			if sub == "runs" {
				c, _ := os.Stat(filepath.Join(".factory", sub, en.Name(), "capsule.md"))
				if c.Mode().Perm() != 0o600 {
					t.Errorf("capsule %v", c.Mode())
				}
			}
		}
	}
}

// review #298-2: SIGTERM to efk next kills the worker group (no orphan holding the token).
func TestNextSignalKillsWorker(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip()
	}
	if os.Getenv("EFK_SIGNAL_CHILD") == "1" {
		Register("next", Next(effect.NewRegistry()))
		_ = Run([]string{"efk", "next", "--role", "engineer"}, os.Stdout, os.Stderr)
		return
	}
	dir := t.TempDir()
	t.Chdir(dir)
	pidf := filepath.Join(dir, "pid")
	applyCfg(t, effect.NewRegistry(), "roles:\n  engineer: {command: \"echo $$ > "+pidf+"; exec sleep 30\"}\n")
	queue(t, "t1")
	cmd := exec.Command(os.Args[0], "-test.run=^TestNextSignalKillsWorker$")
	cmd.Env = append(os.Environ(), "EFK_SIGNAL_CHILD=1")
	cmd.Dir = dir
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var pid int
	for i := 0; i < 100 && pid == 0; i++ {
		time.Sleep(50 * time.Millisecond)
		b, _ := os.ReadFile(pidf)
		pid = atoi(strings.TrimSpace(string(b)))
	}
	if pid == 0 {
		_ = cmd.Process.Kill()
		t.Fatal("worker never started")
	}
	_ = cmd.Process.Signal(syscall.SIGTERM)
	_ = cmd.Wait()
	for i := 0; i < 100; i++ {
		if syscall.Kill(pid, 0) != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	t.Fatalf("worker %d outlived efk", pid)
}

// applyCfg writes and applies .factory/efk.yaml (a human act in tests).
func applyCfg(t *testing.T, reg *effect.Registry, yaml string) {
	t.Helper()
	_ = os.MkdirAll(".factory", 0o755)
	if err := os.WriteFile(".factory/efk.yaml", []byte(yaml), 0o644); err != nil {
		t.Fatal(err)
	}
	Register("pending", Pending(reg))
	Register("apply", Apply(reg))
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

func atoi(s string) int {
	n := 0
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0
		}
		n = n*10 + int(c-'0')
	}
	return n
}

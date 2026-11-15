//go:build unix

package cli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

func orphan(t *testing.T, runID string) int {
	t.Helper()
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { _ = cmd.Wait() }()
	t.Cleanup(func() { worker.KillGroup(cmd.Process.Pid) })
	d := filepath.Join(".factory", "runs", runID)
	_ = os.MkdirAll(d, 0o700)
	_ = os.WriteFile(filepath.Join(d, "pgid"), []byte(strconv.Itoa(cmd.Process.Pid)), 0o600)
	return cmd.Process.Pid
}

func waitDead(pg int) bool {
	for range 200 {
		if !worker.GroupAlive(pg) {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return false
}

func TestSweepKillsStaleGroupsAndExpiresDeadClaims(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("sweep", Sweep)
	seedClaim(t, "tok-1") // t1 claimed by r1
	live := orphan(t, "r1")
	stale := orphan(t, "r-gone") // no task claims this run
	c, out, e := run(t, nil, "sweep")
	if c != 0 || !waitDead(stale) || !worker.GroupAlive(live) || !strings.Contains(out, `"killed":["r-gone"]`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if _, err := os.Stat(filepath.Join(".factory", "runs", "r-gone", "pgid")); !os.IsNotExist(err) {
		t.Fatal("pgid file kept")
	}
	worker.KillGroup(live)
	waitDead(live)
	if c, out, e := run(t, nil, "sweep"); c != 0 || !strings.Contains(out, `"expired":["t1"]`) {
		t.Fatalf("%s %s", out, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusQueued || tk.LastError != "WORKER_GONE" {
		t.Fatalf("%+v", tk)
	}
}

func TestNextRefusesLowDisk(t *testing.T) {
	workSetup(t, "limits:\n  min_free_disk_mb: 999999999\n")
	Register("next", Next(effect.NewRegistry()))
	queue(t, "t1")
	if c, _, e := run(t, nil, "next", "--role", "engineer"); c == 0 || !strings.Contains(e, "DISK_LOW") {
		t.Fatalf("%d %s", c, e)
	}
	if task(t, "t1").Status != board.StatusQueued {
		t.Fatal("claimed despite low disk")
	}
}

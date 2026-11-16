//go:build unix

package worker

import (
	"os/exec"
	"syscall"
	"testing"
	"time"
)

func TestGroupAliveAndKill(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	pg := cmd.Process.Pid
	if !GroupAlive(pg) {
		t.Fatal("not alive")
	}
	KillGroup(pg)
	_ = cmd.Wait()
	deadline := time.Now().Add(2 * time.Second)
	for GroupAlive(pg) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if GroupAlive(pg) {
		t.Fatal("still alive")
	}
	if FreeMB(t.TempDir()) <= 0 {
		t.Fatal("free disk")
	}
}

func TestPgidRecordIdentifiesLeader(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { KillGroup(cmd.Process.Pid); _ = cmd.Wait() }()
	pg, start, ok := ParsePgidRecord(PgidRecord(cmd.Process.Pid))
	if !ok || pg != cmd.Process.Pid || start == "" || !SameLeader(pg, start) {
		t.Fatalf("%d %q %v", pg, start, ok)
	}
	if SameLeader(pg, "other") || SameLeader(pg, "") {
		t.Fatal("mismatched start time accepted")
	}
}

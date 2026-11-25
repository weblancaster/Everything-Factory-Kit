package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/gate"
)

// AC-G4: the live gate files hold the runner's redacted output, each gate capped at liveGateBytes,
// and a state replaced as gates start and end; a link planted where gates.log goes is replaced, not
// followed.
func TestLiveGateLogCapsRedactsAndRefusesLinks(t *testing.T) {
	dir := t.TempDir()
	rd := filepath.Join(dir, "runs", "r1")
	if err := os.MkdirAll(rd, 0o700); err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(t.TempDir(), "victim")
	if err := os.WriteFile(victim, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(rd, LiveGateLogName)); err != nil {
		t.Fatal(err)
	}
	var errw strings.Builder
	live := openLiveGateLog(dir, "r1", &errw)
	token := "ghp_" + strings.Repeat("A", 36)
	_, err := gate.Run(context.Background(), gate.Spec{
		Commands: map[string]string{"a": "echo " + token, "b": "head -c 300000 /dev/zero | tr '\\0' x"},
		Dir:      dir, Env: os.Environ(), Slots: 1, LockDir: filepath.Join(dir, "locks"),
		Log: live, OnStart: live.start, OnDone: live.done,
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = live.Close()
	if b, _ := os.ReadFile(victim); string(b) != "keep" {
		t.Fatalf("followed the planted link: the victim now has %d bytes (%s)", len(b), errw.String())
	}
	if fi, err := os.Lstat(filepath.Join(rd, LiveGateLogName)); err != nil || !fi.Mode().IsRegular() {
		t.Fatalf("gates.log is not a regular file: %v", err)
	}
	b, _ := os.ReadFile(filepath.Join(rd, LiveGateLogName))
	log := string(b)
	if strings.Contains(log, token) || !strings.Contains(log, "[REDACTED]") {
		t.Fatalf("output not redacted: %.200q", log)
	}
	i := strings.Index(log, "== gate b\n")
	if i < 0 || len(log)-i > liveGateBytes+200 || !strings.Contains(log[i:], "live output for this gate stops here") {
		t.Fatalf("gate b not capped: header at %d, %d bytes after it", i, len(log)-i)
	}
	var st liveGateState
	sb, _ := os.ReadFile(filepath.Join(rd, LiveGateStateName))
	if json.Unmarshal(sb, &st) != nil || st.Current != "" || len(st.Codes) != 2 || st.Codes["a"] != 0 || st.Codes["b"] != 0 {
		t.Fatalf("state %s", sb)
	}
}

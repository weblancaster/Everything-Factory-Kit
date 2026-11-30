package cli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

var diagOrder = []string{"config", "eventlog", "snapshot", "daemon", "daemon_efk", "killswitch", "claims", "harnesses", "gate_tools", "gh", "disk", "env", "sandbox", "base_branch", "git_pin", "worktree", "cgroup"}

// diagFactory is an applied factory in a temp cwd with every external fact stubbed healthy.
func diagFactory(t *testing.T) {
	t.Helper()
	workSetup(t, "") // applied factory with an engineer role, in a fresh temp cwd
	Register("diagnostics", Diagnostics(effect.NewRegistry()))
	oldGH, oldFree := diagGH, diagFreeMB
	diagGH = func() error { return nil }
	diagFreeMB = func(string) int64 { return 50000 }
	t.Cleanup(func() { diagGH, diagFreeMB = oldGH, oldFree })
	for k := range envNames() {
		t.Setenv(k, "")
		_ = os.Unsetenv(k)
	}
	// sandbox and base_branch: a clean HOME and runtime dir, no git helper, no GitHub calls.
	t.Setenv("HOME", t.TempDir())
	for _, k := range []string{"SSH_AUTH_SOCK", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"} {
		unsetEnv(t, k)
	}
	oldMask, oldRT, oldGit, oldAPI := diagMaskPrefix, diagRuntimeDir, diagGitConfig, diagGHAPI
	t.Cleanup(func() { diagMaskPrefix, diagRuntimeDir, diagGitConfig, diagGHAPI = oldMask, oldRT, oldGit, oldAPI })
	rt := t.TempDir()
	diagRuntimeDir = func() string { return rt }
	diagGitConfig = func(...string) string { return "" }
	diagMaskPrefix = func(worker.MaskOpts) ([]string, error) { return nil, errors.New("diagMaskPrefix not stubbed") }
	diagGHAPI = func(path string) ([]byte, string, error) {
		t.Errorf("unexpected gh api %s", path)
		return nil, "", errors.New("not stubbed")
	}
}

func envNames() map[string]bool {
	m := map[string]bool{}
	for _, kv := range os.Environ() {
		if k, _, _ := strings.Cut(kv, "="); strings.HasPrefix(k, "HERMES_") {
			m[k] = true
		}
	}
	return m
}

func diag(t *testing.T) (int, DiagReport, string) {
	t.Helper()
	c, out, e := run(t, nil, "diagnostics")
	var r DiagReport
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatalf("exit %d out %q err %q", c, out, e)
	}
	return c, r, out
}

func row(t *testing.T, r DiagReport, id string) DiagCheck {
	t.Helper()
	for _, c := range r.Checks {
		if c.ID == id {
			return c
		}
	}
	t.Fatalf("no check %s", id)
	return DiagCheck{}
}

func want(t *testing.T, r DiagReport, id, status string) DiagCheck {
	t.Helper()
	c := row(t, r, id)
	if c.Status != status {
		t.Fatalf("%s: got %s (%s), want %s", id, c.Status, c.Detail, status)
	}
	if status != diagOK && c.Fix == "" {
		t.Fatalf("%s: %s without fix", id, status)
	}
	return c
}

func seedSnapshot(t *testing.T) {
	t.Helper()
	seedClaim(t, "tok")
	s := store.Open(".factory", store.Options{})
	if err := s.Close(context.Background()); err != nil { // Close writes snapshot.json
		t.Fatal(err)
	}
}

func TestDiagnosticsOrderShapeAndExit(t *testing.T) {
	diagFactory(t)
	// Make the one expected non-ok rows deterministic: daemon is not installed in a temp dir.
	c, r, out := diag(t)
	if c != 0 || r.Status != diagWarn {
		t.Fatalf("exit %d status %s: %s", c, r.Status, out)
	}
	if len(r.Checks) != len(diagOrder) {
		t.Fatalf("%d checks", len(r.Checks))
	}
	for i, id := range diagOrder {
		if r.Checks[i].ID != id {
			t.Fatalf("pos %d is %s want %s", i, r.Checks[i].ID, id)
		}
	}
	var raw map[string]any
	_ = json.Unmarshal([]byte(out), &raw)
	chk := raw["checks"].([]any)[0].(map[string]any)
	for _, k := range []string{"id", "status", "detail", "fix"} {
		if _, ok := chk[k]; !ok {
			t.Fatalf("missing key %s", k)
		}
	}
	want(t, r, "config", diagOK)
	want(t, r, "eventlog", diagOK)
	want(t, r, "snapshot", diagOK)
	want(t, r, "daemon", diagWarn)
	want(t, r, "daemon_efk", diagOK)
	want(t, r, "killswitch", diagOK)
	want(t, r, "claims", diagOK)
	want(t, r, "harnesses", diagOK)
	want(t, r, "gate_tools", diagOK)
	want(t, r, "gh", diagOK)
	want(t, r, "disk", diagOK)
	want(t, r, "env", diagOK)
	want(t, r, "sandbox", diagOK)
	want(t, r, "base_branch", diagOK)
}

func TestDiagnosticsConfig(t *testing.T) {
	diagFactory(t)
	writeCfg(t, "roles:\n  engineer: {command: \"true\"}\ngates:\n  commands:\n    test: go test ./...\n")
	_, r, _ := diag(t)
	want(t, r, "config", diagWarn)
	writeCfg(t, "roles: [not, a, map\n")
	c, r, _ := diag(t)
	want(t, r, "config", diagFail)
	if c != 1 || r.Status != diagFail {
		t.Fatalf("exit %d status %s", c, r.Status)
	}
}

func TestDiagnosticsEventlog(t *testing.T) {
	diagFactory(t)
	log := filepath.Join(".factory", "events.jsonl")
	b, _ := os.ReadFile(log)
	// broken chain: alter a byte inside the first line's payload
	bad := []byte(strings.Replace(string(b), `"seq":1,`, `"seq":1,"junk":1,`, 1))
	if err := os.WriteFile(log, bad, 0o644); err != nil {
		t.Fatal(err)
	}
	c, r, _ := diag(t)
	want(t, r, "eventlog", diagFail)
	if c != 1 {
		t.Fatalf("exit %d", c)
	}
	// newer format
	newer := strings.Replace(string(b), `"v":3`, `"v":99`, 1)
	if newer == string(b) {
		t.Skip("event v field not found")
	}
	_ = os.WriteFile(log, []byte(newer), 0o644)
	_, r, _ = diag(t)
	if c := want(t, r, "eventlog", diagFail); !strings.Contains(c.Detail, "FORMAT_NEWER") {
		t.Fatalf("%s", c.Detail)
	}
}

func TestDiagnosticsSnapshot(t *testing.T) {
	diagFactory(t)
	seedSnapshot(t)
	_, r, _ := diag(t)
	want(t, r, "snapshot", diagOK)
	snap := filepath.Join(".factory", "snapshot.json")
	good, _ := os.ReadFile(snap)

	// lag behind the tail is normal
	s := store.Open(".factory", store.Options{})
	_ = s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t2", Role: "engineer"})
		return err
	})
	if err := os.WriteFile(snap, good, 0o644); err != nil { // restore the older snapshot
		t.Fatal(err)
	}
	_, r, _ = diag(t)
	want(t, r, "snapshot", diagOK)

	for name, content := range map[string]string{"malformed": "{nope", "offset": strings.Replace(string(good), `"offset":`, `"offset":99999999`, 1)} {
		_ = os.WriteFile(snap, []byte(content), 0o644)
		_, r, _ = diag(t)
		c := want(t, r, "snapshot", diagWarn)
		if c.Fix != "rebuilt automatically on next efk command" {
			t.Fatalf("%s fix %q", name, c.Fix)
		}
	}
	_ = os.Remove(snap)
	_, r, _ = diag(t)
	if c := want(t, r, "snapshot", diagWarn); !strings.Contains(c.Detail, "missing") {
		t.Fatal(c.Detail)
	}
	// state differs at its seq
	var m map[string]any
	_ = json.Unmarshal(good, &m)
	m["board"].(map[string]any)["killswitch"] = true
	b, _ := json.Marshal(m)
	_ = os.WriteFile(snap, b, 0o644)
	c, r, _ := diag(t)
	want(t, r, "snapshot", diagFail)
	if c != 1 {
		t.Fatalf("exit %d", c)
	}
}

func TestDiagnosticsDaemonKillswitchClaims(t *testing.T) {
	diagFactory(t)
	want(t, mustReport(t), "daemon", diagWarn)
	Register("killswitch", Killswitch)
	if c, _, e := run(t, nil, "killswitch", "on", "--reason", "t"); c != 0 {
		t.Fatal(e)
	}
	want(t, mustReport(t), "killswitch", diagWarn)

	// claims: claimed task without a pgid file, then with a live and a dead group
	seedClaim(t, "tok")
	if c := want(t, mustReport(t), "claims", diagWarn); !strings.Contains(c.Detail, "t1") || !strings.Contains(c.Detail, "r1") || c.Fix != "Run `efk sweep`" {
		t.Fatalf("%+v", c)
	}
	_ = os.MkdirAll(filepath.Join(".factory", "runs", "r1"), 0o755)
	_ = os.WriteFile(filepath.Join(".factory", "runs", "r1", "pgid"), []byte("424242\nx\n"), 0o644)
	old := diagGroupOK
	defer func() { diagGroupOK = old }()
	diagGroupOK = func(int, string) bool { return false }
	want(t, mustReport(t), "claims", diagWarn)
	diagGroupOK = func(int, string) bool { return true }
	diagNow = func() time.Time { return time.Now().Add(72 * time.Hour) } // long live runs stay ok
	defer func() { diagNow = time.Now }()
	want(t, mustReport(t), "claims", diagOK)
}

func mustReport(t *testing.T) DiagReport {
	t.Helper()
	_, r, _ := diag(t)
	return r
}

func TestDiagnosticsHarnessesGHDiskEnv(t *testing.T) {
	diagFactory(t)
	writeCfg(t, "roles:\n  engineer: {harness: claude-code, model: claude-sonnet-5.5}\n")
	t.Setenv("PATH", t.TempDir())
	c, r, _ := diag(t)
	want(t, r, "harnesses", diagFail)
	if c != 1 {
		t.Fatalf("exit %d", c)
	}
	bin := t.TempDir()
	_ = os.WriteFile(filepath.Join(bin, "claude"), []byte("#!/bin/sh\n"), 0o755)
	t.Setenv("PATH", bin)
	want(t, mustReport(t), "harnesses", diagOK)

	diagGH = func() error { return os.ErrPermission }
	c, r, _ = diag(t)
	want(t, r, "gh", diagFail)
	if c != 1 {
		t.Fatalf("exit %d", c)
	}
	diagGH = func() error { return nil }

	for free, st := range map[int64]string{2048: diagOK, 1023: diagWarn, 1024: diagOK, 100: diagWarn, 99: diagFail} {
		diagFreeMB = func(string) int64 { return free }
		want(t, mustReport(t), "disk", st)
	}
	for free, st := range map[int64]string{1023: diagWarn, 99: diagFail} {
		diagFreeMB = func(string) int64 { return free }
		_, r, _ := diag(t)
		for _, c := range r.Checks {
			if c.ID == "disk" && !strings.Contains(c.Fix, ".worktrees/") {
				t.Fatalf("%s disk fix does not mention .worktrees/: %q", st, c.Fix)
			}
		}
	}

	diagFreeMB = func(string) int64 { return 50000 }
	t.Setenv("HERMES_TEST_SENTINEL", "s3cr3t-value")
	c, r, out := diag(t)
	want(t, r, "env", diagWarn)
	if c != 0 || strings.Contains(out, "s3cr3t-value") {
		t.Fatalf("exit %d, value leaked: %s", c, out)
	}
}

func TestDiagnosticsReadOnlyAndNoSecrets(t *testing.T) {
	diagFactory(t)
	seedSnapshot(t)
	t.Setenv("GH_TOKEN", "ghp_SENTINELTOKEN")
	t.Setenv("HERMES_X", "env-sentinel-value")
	diagGH = func() error { return os.ErrPermission } // a failing gh must not echo its output either
	before := listing(t)
	c, out, e := run(t, nil, "diagnostics")
	if c != 1 {
		t.Fatalf("exit %d", c)
	}
	for _, s := range []string{"ghp_SENTINELTOKEN", "env-sentinel-value"} {
		if strings.Contains(out, s) || strings.Contains(e, s) {
			t.Fatalf("%s printed", s)
		}
	}
	if after := listing(t); after != before {
		t.Fatalf("files changed:\n%s\n---\n%s", before, after)
	}
}

func listing(t *testing.T) string {
	t.Helper()
	var b strings.Builder
	_ = filepath.Walk(".factory", func(p string, fi os.FileInfo, err error) error {
		if err == nil {
			b.WriteString(p + " " + fi.ModTime().String() + "\n")
		}
		return nil
	})
	return b.String()
}

func TestDiagnosticsWorktreeRow(t *testing.T) {
	diagFactory(t)
	if c, _ := diagRow(t, "worktree"); c.Status != diagOK || !strings.Contains(c.Detail, "no worktree hydration") {
		t.Fatalf("unconfigured: %+v", c)
	}
	diagApplyCfg(t, "worktree:\n  copy_ignored: [.env.local.d]\n  setup: make deps\n")
	if c, _ := diagRow(t, "worktree"); c.Status != diagOK || !strings.Contains(c.Detail, "hydrating 1 ignored paths; setup command set") {
		t.Fatalf("configured: %+v", c)
	}
	diagApplyCfg(t, "worktree:\n  copy_ignored: [secrets]\n  allow_secret_copies: [secrets/dev]\n")
	c, _ := diagRow(t, "worktree")
	if c.Status != diagWarn || !strings.Contains(c.Detail, "secrets/dev") || c.Fix == "" {
		t.Fatalf("allow_secret_copies: %+v", c)
	}
}

func TestDiagnosticsCgroupRow(t *testing.T) {
	diagFactory(t)
	oldOS, oldProbe := diagCgroupOS, diagCgroupProbe
	t.Cleanup(func() { diagCgroupOS, diagCgroupProbe = oldOS, oldProbe })
	probes := 0
	diagCgroupOS = "linux"
	diagCgroupProbe = func() error { probes++; return nil }
	if c, _ := diagRow(t, "cgroup"); c.Status != diagOK || !strings.Contains(c.Detail, "no worker or gate memory limit") || probes != 0 {
		t.Fatalf("no limits must run no probe: %+v probes=%d", c, probes)
	}
	writeCfg(t, "roles:\n  engineer: {command: \"true\"}\nlimits:\n  worker_memory_max: 4G\n") // operational: no apply needed
	c, _ := diagRow(t, "cgroup")
	if c.Status != diagOK || probes != 1 || !strings.Contains(c.Detail, "worker_memory_max 4G, gate_memory_max unset") {
		t.Fatalf("limits + working scopes: %+v probes=%d", c, probes)
	}
	diagCgroupProbe = func() error {
		return efkerr.New("CGROUP_UNAVAILABLE", "cannot confine the run to a memory-capped systemd scope: systemd-run not found")
	}
	c, _ = diagRow(t, "cgroup")
	if c.Status != diagFail || !strings.Contains(c.Detail, "systemd-run not found") || !strings.Contains(c.Fix, "systemd-run --user --scope") {
		t.Fatalf("unavailable: %+v", c)
	}
	diagCgroupOS, probes = "darwin", 0
	c, _ = diagRow(t, "cgroup")
	if c.Status != diagOK || probes != 0 || !strings.Contains(c.Detail, "soft cap") {
		t.Fatalf("macOS: %+v probes=%d", c, probes)
	}
}

func TestDiagnosticsHarnessVersionDrift(t *testing.T) {
	diagFactory(t)
	writeCfg(t, "roles:\n  engineer: {harness: claude-code, model: claude-sonnet-5.5}\n")
	bin := t.TempDir()
	script := "#!/bin/sh\necho 'claude 2.0.0' \necho 'junk'\n"
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)

	// No recorded version (legacy log): the version shows, no warning.
	c := want(t, mustReport(t), "harnesses", diagOK)
	if !strings.Contains(c.Detail, "claude-code claude 2.0.0") {
		t.Fatalf("detail %q", c.Detail)
	}

	claim := func(version string) {
		ctx := context.Background()
		s := store.Open(".factory", store.Options{})
		defer func() { _ = s.Close(ctx) }()
		if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
			if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t-" + version, Role: "engineer"}); err != nil {
				return err
			}
			_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t-" + version, RunID: "r-" + version}, Harness: "claude-code", HarnessVersion: version})
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	claim("claude 2.0.0")
	want(t, mustReport(t), "harnesses", diagOK)

	claim("claude 1.9.0")
	c = want(t, mustReport(t), "harnesses", diagWarn)
	if !strings.Contains(c.Detail, `claude-code was "claude 1.9.0" at its last claim, now "claude 2.0.0"`) {
		t.Fatalf("detail %q", c.Detail)
	}
}

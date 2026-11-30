package cli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// diagApplied writes cfg as efk.yaml and applies it.
func diagApplied(t *testing.T, cfg string) {
	t.Helper()
	writeCfg(t, cfg)
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

func fakeBin(t *testing.T, names ...string) string {
	t.Helper()
	bin := t.TempDir()
	for _, n := range names {
		if err := os.WriteFile(filepath.Join(bin, n), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return bin
}

func diagWith(t *testing.T, args ...string) DiagReport {
	t.Helper()
	_, out, e := run(t, nil, append([]string{"diagnostics"}, args...)...)
	var r DiagReport
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatalf("out %q err %q", out, e)
	}
	return r
}

func hasRow(r DiagReport, id string) bool {
	for _, c := range r.Checks {
		if c.ID == id {
			return true
		}
	}
	return false
}

// probeSeams swaps the auth probe seams: spec is the probe every harness gets, calls records runs.
func probeSeams(t *testing.T, spec *harness.ProbeSpec, result func(AuthProbeRun) error) *[]AuthProbeRun {
	t.Helper()
	oldSpec, oldRun := diagAuthProbeSpec, diagAuthProbe
	t.Cleanup(func() { diagAuthProbeSpec, diagAuthProbe = oldSpec, oldRun })
	var calls []AuthProbeRun
	diagAuthProbeSpec = func(harness.Adapter) *harness.ProbeSpec { return spec }
	diagAuthProbe = func(_ context.Context, r AuthProbeRun) error {
		calls = append(calls, r)
		if result == nil {
			return nil
		}
		return result(r)
	}
	return &calls
}

const probeCfg = "roles:\n  engineer: {harness: claude-code, model: claude-sonnet-5.5, env_allow: [PATH, HOME]}\n"

func TestDiagnosticsDefaultRunsNoAuthProbe(t *testing.T) {
	diagFactory(t)
	diagApplied(t, probeCfg)
	t.Setenv("PATH", fakeBin(t, "claude"))
	calls := probeSeams(t, &harness.ProbeSpec{Argv: []string{"claude", "auth", "status"}}, nil)
	r := diagWith(t)
	if len(*calls) != 0 {
		t.Fatalf("default mode ran %d auth probes", len(*calls))
	}
	if hasRow(r, "auth_probe") || len(r.Checks) != len(diagOrder) {
		t.Fatalf("default report has %d rows, auth_probe=%v", len(r.Checks), hasRow(r, "auth_probe"))
	}
}

func TestDiagnosticsProbeAuthRunsInWorkerEnv(t *testing.T) {
	diagFactory(t)
	diagApplied(t, probeCfg)
	bin := fakeBin(t, "claude")
	t.Setenv("PATH", bin)
	t.Setenv("DIAG_NOT_ALLOWED", "x")
	t.Setenv("GH_TOKEN", "gh-secret")
	calls := probeSeams(t, &harness.ProbeSpec{Argv: []string{"claude", "auth", "status"}}, nil)
	r := diagWith(t, "--probe-auth")
	if len(*calls) != 1 {
		t.Fatalf("%d probes", len(*calls))
	}
	got := (*calls)[0]
	if got.Timeout != 10*time.Second {
		t.Errorf("timeout %v", got.Timeout)
	}
	if want := []string{filepath.Join(bin, "claude"), "auth", "status"}; !reflect.DeepEqual(got.Argv, want) {
		t.Errorf("argv %v want %v", got.Argv, want)
	}
	if got.Prefix != nil {
		t.Errorf("prefix %v without mask_credentials", got.Prefix)
	}
	env := strings.Join(got.Env, "\n")
	if !strings.Contains(env, "PATH="+bin) || !strings.Contains(env, "HOME=") || !strings.Contains(env, "GH_CONFIG_DIR=") {
		t.Errorf("env lacks the worker baseline: %s", env)
	}
	for _, leak := range []string{"DIAG_NOT_ALLOWED", "GH_TOKEN", "gh-secret", "EFK_WORKER_TOKEN"} {
		if strings.Contains(env, leak) {
			t.Errorf("env leaks %s", leak)
		}
	}
	if c := row(t, r, "auth_probe"); c.Status != diagOK {
		t.Fatalf("%+v", c)
	}
	if len(r.Checks) != len(diagOrder)+1 || r.Checks[len(r.Checks)-1].ID != "auth_probe" {
		t.Fatalf("rows %d", len(r.Checks))
	}
}

func TestDiagnosticsProbeAuthMaskPrefix(t *testing.T) {
	diagFactory(t)
	diagApplied(t, probeCfg+"sandbox: {mask_credentials: true}\n")
	t.Setenv("PATH", fakeBin(t, "claude"))
	prefix := []string{"/usr/bin/bwrap", "--ro-bind", "/", "/", "--"}
	diagMaskPrefix = func(worker.MaskOpts) ([]string, error) { return prefix, nil }
	calls := probeSeams(t, &harness.ProbeSpec{Argv: []string{"claude", "auth", "status"}}, nil)
	diagWith(t, "--probe-auth")
	if len(*calls) != 1 || !reflect.DeepEqual((*calls)[0].Prefix, prefix) {
		t.Fatalf("calls %+v", *calls)
	}
	// Masking required but unavailable: nothing runs unmasked.
	diagMaskPrefix = func(worker.MaskOpts) ([]string, error) { return nil, errors.New("no bwrap") }
	*calls = nil
	r := diagWith(t, "--probe-auth")
	if c := want(t, r, "auth_probe", diagWarn); len(*calls) != 0 || !strings.Contains(c.Detail, "masking cannot run") {
		t.Fatalf("%d calls, %+v", len(*calls), c)
	}
}

func TestDiagnosticsProbeAuthResults(t *testing.T) {
	diagFactory(t)
	diagApplied(t, probeCfg)
	t.Setenv("PATH", fakeBin(t, "claude"))
	spec := &harness.ProbeSpec{Argv: []string{"claude", "auth", "status"}}

	probeSeams(t, spec, func(AuthProbeRun) error { return errProbeTimeout })
	c := want(t, diagWith(t, "--probe-auth"), "auth_probe", diagWarn)
	if !strings.Contains(c.Detail, "timed out after 10s") || !strings.Contains(c.Fix, "Sign in with the claude CLI") {
		t.Errorf("timeout: %+v", c)
	}

	probeSeams(t, spec, func(AuthProbeRun) error { return exec.Command("/bin/sh", "-c", "exit 3").Run() })
	c = want(t, diagWith(t, "--probe-auth"), "auth_probe", diagWarn)
	if !strings.Contains(c.Detail, "exit 3") {
		t.Errorf("exit: %+v", c)
	}

	probeSeams(t, nil, nil) // no verified subcommand: skip, never run
	calls := probeSeams(t, nil, nil)
	r := diagWith(t, "--probe-auth")
	c = row(t, r, "auth_probe")
	if c.Status != diagSkip || len(*calls) != 0 || !strings.Contains(c.Detail, "no verified auth-status subcommand") {
		t.Errorf("nil probe: %d calls, %+v", len(*calls), c)
	}
	if r.Status == diagFail {
		t.Errorf("skip made the report %s", r.Status)
	}

	// A denylisted probe is refused, never run.
	calls = probeSeams(t, &harness.ProbeSpec{Argv: []string{"pi", "auth", "print-api-key"}}, nil)
	c = want(t, diagWith(t, "--probe-auth"), "auth_probe", diagWarn)
	if len(*calls) != 0 || !strings.Contains(c.Detail, "refused") {
		t.Errorf("denylist: %d calls, %+v", len(*calls), c)
	}

	// A harness that is not on the worker PATH does not run.
	t.Setenv("PATH", t.TempDir())
	calls = probeSeams(t, spec, nil)
	c = want(t, diagWith(t, "--probe-auth"), "auth_probe", diagWarn)
	if len(*calls) != 0 || !strings.Contains(c.Detail, "not on the worker PATH") {
		t.Errorf("missing bin: %d calls, %+v", len(*calls), c)
	}
}

// A pending efk.yaml edit never reaches the probe; an applied one does.
func TestDiagnosticsProbeAuthEnvAllowIsApplied(t *testing.T) {
	diagFactory(t)
	diagApplied(t, "roles:\n  engineer: {harness: claude-code, model: claude-sonnet-5.5, env_allow: [PATH, HOME, DIAG_APPLIED]}\n")
	t.Setenv("PATH", fakeBin(t, "claude"))
	t.Setenv("DIAG_APPLIED", "applied-value")
	t.Setenv("DIAG_PENDING", "pending-value")
	writeCfg(t, "roles:\n  engineer: {harness: claude-code, model: claude-sonnet-5.5, env_allow: [PATH, HOME, DIAG_APPLIED, DIAG_PENDING]}\n")
	calls := probeSeams(t, &harness.ProbeSpec{Argv: []string{"claude", "auth", "status"}}, nil)
	diagWith(t, "--probe-auth")
	if len(*calls) != 1 {
		t.Fatalf("%d probes", len(*calls))
	}
	env := strings.Join((*calls)[0].Env, "\n")
	if !strings.Contains(env, "DIAG_APPLIED=applied-value") {
		t.Errorf("applied env_allow missing: %s", env)
	}
	if strings.Contains(env, "DIAG_PENDING") || strings.Contains(env, "pending-value") {
		t.Errorf("pending env_allow reached the probe: %s", env)
	}
}

func TestRunAuthProbeDiscardsOutputAndTimesOut(t *testing.T) {
	bin := t.TempDir()
	script := func(name, body string) string {
		p := filepath.Join(bin, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	run := func(p string, d time.Duration) error {
		return runAuthProbe(context.Background(), AuthProbeRun{Argv: []string{p}, Env: []string{"PATH=/usr/bin:/bin"}, Dir: bin, Timeout: d})
	}
	// Output on both streams is dropped; empty stdin (/dev/null) is what the probe reads.
	if err := run(script("ok", "echo secret-out; echo secret-err >&2; [ -z \"$(cat)\" ]\n"), 5*time.Second); err != nil {
		t.Fatalf("exit 0 expected: %v", err)
	}
	var ee *exec.ExitError
	if err := run(script("bad", "echo secret >&2; exit 3\n"), 5*time.Second); !errors.As(err, &ee) || ee.ExitCode() != 3 || strings.Contains(err.Error(), "secret") {
		t.Fatalf("exit 3 expected without output: %v", err)
	}
	if err := run(script("slow", "sleep 10\n"), 200*time.Millisecond); !errors.Is(err, errProbeTimeout) {
		t.Fatalf("timeout expected: %v", err)
	}
}

func TestDiagnosticsGateToolsDaemonPath(t *testing.T) {
	diagFactory(t)
	diagApplied(t, "roles:\n  engineer: {command: \"true\"}\ngates:\n  commands:\n    lint: make lint\n    test: go test ./... | tee out\n")
	// No daemon service: the current PATH is used.
	t.Setenv("PATH", fakeBin(t, "make", "go", "tee"))
	want(t, mustReport(t), "gate_tools", diagOK)

	// An installed service's PATH wins over the current one.
	old := serviceOS
	serviceOS = "linux"
	t.Cleanup(func() { serviceOS = old })
	sp, err := serviceFor(".factory", repoRoot(".factory"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(sp.File), 0o755); err != nil {
		t.Fatal(err)
	}
	daemonBin := fakeBin(t, "make", "go")
	if err := os.WriteFile(sp.File, []byte("[Service]\nEnvironment=PATH="+daemonBin+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	c := want(t, mustReport(t), "gate_tools", diagWarn)
	if !strings.Contains(c.Detail, "gate test: tee not on the daemon PATH") || strings.Contains(c.Detail, "make") || strings.Contains(c.Detail, "gate test: go ") {
		t.Errorf("detail %q", c.Detail)
	}
	if !strings.Contains(c.Fix, "docs/linux.md") || !strings.Contains(c.Fix, "efk daemon install") {
		t.Errorf("fix %q", c.Fix)
	}
	// The harnesses row resolves binaries on the same PATH.
	diagApplied(t, probeCfg)
	t.Setenv("PATH", fakeBin(t, "claude"))
	if c := want(t, mustReport(t), "harnesses", diagFail); !strings.Contains(c.Detail, "claude not on the daemon PATH") {
		t.Errorf("harnesses: %q", c.Detail)
	}
	// Add the tool to the daemon PATH: clean.
	if err := os.WriteFile(sp.File, []byte("[Service]\nEnvironment=PATH="+daemonBin+":"+fakeBin(t, "tee", "claude")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	want(t, mustReport(t), "harnesses", diagOK)
}

func TestGateExecutables(t *testing.T) {
	cases := []struct {
		cmd  string
		want []gateExec
		bad  bool
	}{
		{cmd: "make lint", want: []gateExec{{Tok: "make"}}},
		{cmd: "KEY=V cd sub && bun test", want: []gateExec{{Tok: "bun", AfterCd: true}}},
		{cmd: "A=1 B=2 go test ./... | tee out", want: []gateExec{{Tok: "go"}, {Tok: "tee"}}},
		{cmd: "sh -c 'x && y'", want: []gateExec{{Tok: "sh"}}},
		{cmd: `bash -c "a; b | c"`, want: []gateExec{{Tok: "bash"}}},
		{cmd: "./scripts/t.sh", want: []gateExec{{Tok: "./scripts/t.sh"}}},
		{cmd: "cd sub && ./t.sh", want: []gateExec{{Tok: "./t.sh", AfterCd: true}}},
		{cmd: "env -i A=1 go test", want: []gateExec{{Tok: "go"}}},
		{cmd: "set -e; export A=1; : ; true && make", want: []gateExec{{Tok: "make"}}},
		{cmd: "export A=1", want: nil},
		{cmd: "go test 2>&1 || make x", want: []gateExec{{Tok: "go"}, {Tok: "make"}}},
		{cmd: "a\nb", want: []gateExec{{Tok: "a"}, {Tok: "b"}}},
		{cmd: "echo 'a $(b)'", want: []gateExec{{Tok: "echo"}}},
		{cmd: "$(foo) bar", bad: true},
		{cmd: "echo `foo`", bad: true},
		{cmd: `echo "$(foo)"`, bad: true},
		{cmd: "go test 'unterminated", bad: true},
		{cmd: `go test "unterminated`, bad: true},
		{cmd: "(cd x && make)", bad: true},
		{cmd: "make && { a; }", bad: true},
		{cmd: "if true; then make; fi", bad: true},
		{cmd: "for i in 1; do make; done", bad: true},
		{cmd: "while true; do x; done", bad: true},
		{cmd: "case x in x) a;; esac", bad: true},
		{cmd: "$GO test", bad: true},
		{cmd: "diff <(a) <(b)", bad: true},
		{cmd: "cat <<EOF\nx\nEOF", bad: true},
		{cmd: "env -u X make", bad: true},
	}
	for _, c := range cases {
		got, err := gateExecutables(c.cmd)
		if c.bad {
			if !errors.Is(err, errGateGrammar) {
				t.Errorf("%q: want grammar error, got %v %v", c.cmd, got, err)
			}
			continue
		}
		if err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%q: got %v %v, want %v", c.cmd, got, err, c.want)
		}
	}
}

func TestGateToolProblems(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "scripts"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "scripts", "t.sh"), []byte("#!/bin/sh\n"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "scripts", "plain.sh"), []byte("#!/bin/sh\n"), 0o644)
	path := fakeBin(t, "make", "go")
	cmds := map[string]string{
		"lint":     "make lint",
		"script":   "./scripts/t.sh",
		"plain":    "./scripts/plain.sh",
		"gone":     "./scripts/nope.sh",
		"afterCd":  "cd sub && ./t.sh",
		"subst":    "$(foo) bar",
		"quote":    "make 'x",
		"missing":  "bun test",
		"relative": "go test ./...",
	}
	got := strings.Join(gateToolProblems(cmds, path, root), "\n")
	for _, want := range []string{
		"gate missing: bun not on the daemon PATH",
		"gate plain: ./scripts/plain.sh is not an executable file",
		"gate gone: ./scripts/nope.sh is not an executable file",
		"cannot analyze gate command afterCd",
		"cannot analyze gate command subst",
		"cannot analyze gate command quote",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	for _, clean := range []string{"gate lint", "gate script", "gate relative"} {
		if strings.Contains(got, clean) {
			t.Errorf("%q flagged:\n%s", clean, got)
		}
	}
	// A relative PATH entry is no tool directory.
	if p := lookPathIn("make", "bin:"+path); p == "" || !strings.HasPrefix(p, path) {
		t.Errorf("lookPathIn = %q", p)
	}
	if p := lookPathIn("make", "bin"); p != "" {
		t.Errorf("relative PATH entry resolved: %q", p)
	}
}

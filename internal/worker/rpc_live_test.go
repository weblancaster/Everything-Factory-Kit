//go:build unix

package worker

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker/masktest"
)

// TestRPCClientHelperProcess is the worker side of the live tests: re-run as a child of the
// sandbox, it calls `submit` over EFK_KERNEL_SOCK like `efk submit` does. It does nothing in a
// normal run.
func TestRPCClientHelperProcess(t *testing.T) {
	sock := os.Getenv("EFK_KERNEL_SOCK")
	if os.Getenv("EFK_RPC_HELPER") != "1" || sock == "" {
		return
	}
	raw, err := RPCCall(context.Background(), sock, os.Getenv("EFK_WORKER_TOKEN"), RPCSubmitPath, nil)
	if err != nil || !strings.Contains(string(raw), `"submitted"`) {
		t.Fatalf("submit over the kernel socket: %q %v", raw, err)
	}
}

// rpcLiveFixture is a factory dir with a run and an artifacts dir, a kernel RPC server, and the env
// and script of the worker that probes the sandbox.
type rpcLiveFixture struct {
	factory, runDir, artDir string
	submits                 *atomic.Int32
	env                     []string
	script                  string
}

func newRPCLiveFixture(t *testing.T) rpcLiveFixture {
	t.Helper()
	root := t.TempDir()
	f := rpcLiveFixture{factory: filepath.Join(root, ".factory")}
	f.runDir, f.artDir = filepath.Join(f.factory, "runs", "r1"), filepath.Join(f.factory, "artifacts", "r1")
	for _, d := range []string{f.runDir, f.artDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []string{"events.jsonl", "efk.yaml"} {
		if err := os.WriteFile(filepath.Join(f.factory, n), []byte("seed\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	s, tok, submits, _ := startTestRPC(t)
	f.submits = submits
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	f.env = []string{"PATH=" + os.Getenv("PATH"), "EFK_KERNEL_SOCK=" + s.Sock, "EFK_WORKER_TOKEN=" + tok, "EFK_RPC_HELPER=1",
		"F=" + f.factory, "RUN=" + f.runDir, "ART=" + f.artDir, "BIN=" + exe}
	f.script = `w() { if (echo changed >> "$1") 2>/dev/null; then echo "$2=writable"; else echo "$2=denied"; fi; }
w "$F/events.jsonl" events
w "$F/efk.yaml" yaml
w "$F/new-file" newfile
w "$RUN/result.json" result
w "$ART/progress.md" progress
"$BIN" -test.run='^TestRPCClientHelperProcess$' >"$RUN/helper.log" 2>&1; echo "submit=$?"
`
	return f
}

// assertEnforced checks the worker's report and the host's files: .factory is read-only, the run's
// own dirs are writable, and the submit went through the socket.
func (f rpcLiveFixture) assertEnforced(t *testing.T, out string) {
	t.Helper()
	got := map[string]string{}
	for _, l := range strings.Split(strings.TrimSpace(out), "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(l), "="); ok {
			got[k] = v
		}
	}
	for k, want := range map[string]string{"events": "denied", "yaml": "denied", "newfile": "denied", "result": "writable", "progress": "writable", "submit": "0"} {
		if got[k] != want {
			helper, _ := os.ReadFile(filepath.Join(f.runDir, "helper.log"))
			t.Errorf("%s=%q, want %q\nworker output:\n%s\nhelper log:\n%s", k, got[k], want, out, helper)
		}
	}
	for _, n := range []string{"events.jsonl", "efk.yaml"} {
		if b, _ := os.ReadFile(filepath.Join(f.factory, n)); string(b) != "seed\n" {
			t.Errorf("%s was modified: %q", n, b)
		}
	}
	if _, err := os.Stat(filepath.Join(f.factory, "new-file")); err == nil {
		t.Error(".factory/new-file was created")
	}
	for _, p := range []string{filepath.Join(f.runDir, "result.json"), filepath.Join(f.artDir, "progress.md")} {
		if b, err := os.ReadFile(p); err != nil || string(b) != "changed\n" {
			t.Errorf("%s: %q %v", p, b, err)
		}
	}
	if f.submits.Load() != 1 {
		t.Errorf("the kernel handled %d submits, want 1", f.submits.Load())
	}
}

// A worker under the production bwrap mask cannot change .factory/events.jsonl or efk.yaml, can
// write its run_dir and artifacts_dir, and can submit over EFK_KERNEL_SOCK. No skip on a Linux
// host where bwrap runs; EFK_REQUIRE_MASK_TESTS=1 turns an unavailable bwrap into a failure.
func TestWorkerRPCBwrapLive(t *testing.T) {
	bwrapOnly(t)
	f := newRPCLiveFixture(t)
	prefix := masktest.PrefixOrSkip(t, func() ([]string, error) {
		return MaskPrefix(MaskOpts{FactoryDir: f.factory, RunDir: f.runDir, ArtifactsDir: f.artDir})
	})
	var log strings.Builder
	res, err := Run(context.Background(), Spec{Prefix: prefix, Shell: f.script, Dir: t.TempDir(), Env: f.env, Log: &log, Timeout: time.Minute})
	if err != nil || res.Code != 0 {
		t.Fatalf("worker: %v %+v\n%s", err, res, log.String())
	}
	f.assertEnforced(t, log.String())
	// Control: the same worker without the mask can write .factory, so the probe is not vacuous.
	c := newRPCLiveFixture(t)
	var clog strings.Builder
	if res, err := Run(context.Background(), Spec{Shell: c.script, Dir: t.TempDir(), Env: c.env, Log: &clog, Timeout: time.Minute}); err != nil || res.Code != 0 {
		t.Fatalf("control worker: %v %+v\n%s", err, res, clog.String())
	}
	if !strings.Contains(clog.String(), "events=writable") || !strings.Contains(clog.String(), "yaml=writable") {
		t.Fatalf("an unmasked worker could not write .factory:\n%s", clog.String())
	}
}

// Under Seatbelt the .factory deny and the run_dir/artifacts_dir allows (in that order: the last
// matching rule wins) give the same three results as bwrap. Needs macOS: skipped elsewhere.
func TestWorkerRPCSeatbeltLive(t *testing.T) {
	seatbeltLiveOnly(t)
	f := newRPCLiveFixture(t)
	in := seatbeltInput{FactoryDir: f.factory, WritableDirs: []string{f.runDir, f.artDir}}
	out, err := runSeatbelt(t, in, f.env, f.script)
	if err != nil {
		t.Fatalf("worker: %v\n%s", err, out)
	}
	f.assertEnforced(t, out)
	// The production path builds the same profile from MaskOpts.
	prefix, err := MaskPrefix(MaskOpts{FactoryDir: f.factory, RunDir: f.runDir, ArtifactsDir: f.artDir})
	if err != nil {
		t.Fatal(err)
	}
	profile := prefix[2]
	for _, want := range []string{"(deny file-write* (subpath \"" + canonicalPath(f.factory) + "\"))", "(allow file-write* (subpath \"" + canonicalPath(f.runDir) + "\"))"} {
		if !strings.Contains(profile, want) {
			t.Errorf("profile lacks %s:\n%s", want, profile)
		}
	}
	if strings.Index(profile, "(deny file-write* (subpath \""+canonicalPath(f.factory)) > strings.Index(profile, "(allow file-write* (subpath") {
		t.Error("the .factory deny must come before the run_dir allow")
	}
}

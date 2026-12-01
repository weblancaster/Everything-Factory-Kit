package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// serveKernel starts the kernel RPC for the factory in the cwd, as efk next does, counting the
// calls that reach the handlers. It returns the socket path.
func serveKernel(t *testing.T, reg *effect.Registry, tok string) (string, *atomic.Int32) {
	t.Helper()
	dir, err := filepath.Abs(".factory")
	if err != nil {
		t.Fatal(err)
	}
	h := kernelHandlers(&cfgEnv{reg: reg, dir: dir}, tok, config.Role{Model: "openai/gpt-6", Harness: "codex"})
	var calls atomic.Int32
	sub, app := h.Submit, h.Approve
	h.Submit = func(ctx context.Context) (json.RawMessage, error) { calls.Add(1); return sub(ctx) }
	h.Approve = func(ctx context.Context, e, j string) (json.RawMessage, error) {
		calls.Add(1)
		return app(ctx, e, j)
	}
	s, err := worker.StartRPC(worker.TokenSHA(tok), h)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s.Sock, &calls
}

func lastEvent(t *testing.T, typ string) eventlog.Event {
	t.Helper()
	var last eventlog.Event
	_ = store.Open(".factory", store.Options{}).Tail(context.Background(), 0, func(e eventlog.Event) error {
		if e.Type == typ {
			last = e
		}
		return nil
	})
	if last.Type != typ {
		t.Fatalf("no %s event", typ)
	}
	return last
}

// `efk submit` in a worker with EFK_KERNEL_SOCK is recorded by the kernel, as the run's agent,
// including when the run_dir is longer than 120 bytes (the socket path does not depend on it).
func TestWorkerRPCSubmitOverKernelSocket(t *testing.T) {
	workSetup(t, "")
	runID := "r-" + strings.Repeat("long", 25)
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer"}); err != nil {
			return err
		}
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: runID}, WorkerTokenSHA256: worker.TokenSHA("tok-rpc")})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(ctx)
	abs, _ := filepath.Abs(".factory")
	if rd := filepath.Join(abs, "runs", runID); len(rd) <= 120 {
		t.Fatalf("run_dir is %d bytes, want > 120", len(rd))
	}
	writeResult(t, runID, `{"summary":"done over the socket"}`)
	sock, calls := serveKernel(t, effect.NewRegistry(), "tok-rpc")
	if len(sock) > 100 {
		t.Fatalf("socket path %s is %d bytes", sock, len(sock))
	}
	// The worker's own dir is a place it cannot write: a bogus --dir proves it never opens one.
	c, out, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-rpc", "EFK_KERNEL_SOCK": sock, "EFK_DIR": filepath.Join(t.TempDir(), "no-such-factory")}, "submit")
	if c != 0 || !strings.Contains(out, `"summary":"done over the socket"`) || calls.Load() != 1 {
		t.Fatalf("submit: %d %s %s (kernel calls %d)", c, out, e, calls.Load())
	}
	if tk := task(t, "t1"); tk.Status != board.StatusSubmitted {
		t.Fatalf("%+v", tk)
	}
	if ev := lastEvent(t, "submitted"); ev.Actor.Kind != "agent" || ev.Actor.ID != runID || ev.Actor.Model != "openai/gpt-6" || ev.Actor.Harness != "codex" {
		t.Fatalf("submitted by %+v", ev.Actor)
	}
	// A kernel-side failure keeps its error code through the socket.
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-rpc", "EFK_KERNEL_SOCK": sock}, "submit"); c == 0 || !strings.Contains(e, "TASK_NOT_CLAIMED") {
		t.Fatalf("second submit: %d %s", c, e)
	}
}

// A wrong token over the socket is refused (401) and nothing is recorded.
func TestWorkerRPCSubmitWrongTokenRefused(t *testing.T) {
	workSetup(t, "")
	seedClaim(t, "tok-1")
	writeResult(t, "r1", `{"summary":"s"}`)
	sock, calls := serveKernel(t, effect.NewRegistry(), "tok-1")
	c, out, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-other", "EFK_KERNEL_SOCK": sock}, "submit")
	if c == 0 || !strings.Contains(e, "401") || calls.Load() != 0 || task(t, "t1").Status != board.StatusClaimed {
		t.Fatalf("%d %s %s (kernel calls %d)", c, out, e, calls.Load())
	}
}

// `efk approve effect:<id> --justify` in a worker with EFK_KERNEL_SOCK is recorded by the kernel.
func TestWorkerRPCApproveJustifyOverKernelSocket(t *testing.T) {
	reg, _ := floorRig(t, "HUMAN", "")
	wantApprovalRequired(t)
	sock, calls := serveKernel(t, reg, "tok-rpc")
	env := map[string]string{"EFK_RUN_ID": "r1", "EFK_MODEL": "openai/gpt-6", "EFK_WORKER_TOKEN": "tok-rpc", "EFK_KERNEL_SOCK": sock}
	c, out, e := run(t, env, "approve", "effect:"+mergeA1, "--justify", why)
	if c != 0 || !strings.Contains(out, `"approved_via":"self"`) || calls.Load() != 1 {
		t.Fatalf("approve --justify: %d %s %s (kernel calls %d)", c, out, e, calls.Load())
	}
	if ev := lastEvent(t, "effect_approved"); ev.Actor.Kind != "agent" {
		t.Fatalf("approved by %+v", ev.Actor)
	}
	if ef := floorEffect(t, mergeA1); ef.ApprovedVia != "self" {
		t.Fatalf("%+v", ef)
	}
	// Over the socket only an effect self-approval is served: an output and a human --confirm are not.
	if c, _, e := run(t, env, "approve", "output:t1", "--justify", why); c == 0 || !strings.Contains(e, "APPROVAL_FROM_WORKER") {
		t.Fatalf("output approve: %d %s", c, e)
	}
	if calls.Load() != 1 {
		t.Fatalf("a refused request reached the kernel: %d", calls.Load())
	}
}

// efk next serves the worker RPC for the life of the run: EFK_KERNEL_SOCK is in the worker's env,
// the worker's submit over it is recorded, and the socket's temp dir is gone when next returns.
func TestWorkerRPCNextServesAndCleansUp(t *testing.T) {
	stallSetup(t, "")
	queue(t, "t1")
	var sockDir string
	old := workerRunHook
	t.Cleanup(func() { workerRunHook = old })
	workerRunHook = func(ctx context.Context, s worker.Spec) (worker.Result, error) {
		sock := envValue(s.Env, "EFK_KERNEL_SOCK")
		if sock == "" || len(sock) > 100 || filepath.Base(sock) != "k.sock" || !strings.HasPrefix(sock, "/tmp/efk-") {
			t.Errorf("EFK_KERNEL_SOCK=%q", sock)
			return worker.Result{}, nil
		}
		sockDir = filepath.Dir(sock)
		if st, err := os.Stat(sockDir); err != nil || st.Mode().Perm() != 0o700 {
			t.Errorf("socket dir: %v %v", st, err)
		}
		if err := os.WriteFile(envValue(s.Env, "EFK_RESULT_PATH"), []byte(`{"summary":"from the worker"}`), 0o600); err != nil {
			t.Error(err)
		}
		raw, err := worker.RPCCall(ctx, sock, envValue(s.Env, "EFK_WORKER_TOKEN"), worker.RPCSubmitPath, nil)
		if err != nil || !strings.Contains(string(raw), "from the worker") {
			t.Errorf("submit over the socket: %q %v", raw, err)
		}
		if _, err := worker.RPCCall(ctx, sock, "wrong", worker.RPCSubmitPath, nil); err == nil || !strings.Contains(err.Error(), "401") {
			t.Errorf("wrong token: %v", err)
		}
		return worker.Result{}, nil
	}
	if c, out, e := run(t, nil, "next", "--role", "engineer", "--settle"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if tk := task(t, "t1"); tk.Status != board.StatusSubmitted {
		t.Fatalf("%+v", tk)
	}
	if ev := lastEvent(t, "submitted"); ev.Actor.Kind != "agent" || ev.Actor.ID != task(t, "t1").RunID {
		t.Fatalf("submitted by %+v", ev.Actor)
	}
	if sockDir == "" {
		t.Fatal("the worker never ran")
	}
	if _, err := os.Stat(sockDir); !os.IsNotExist(err) {
		t.Fatalf("socket dir %s survives efk next: %v", sockDir, err)
	}
}

// Under sandbox.mask_credentials efk next binds .factory read-only and only the run's own
// directories read-write (bwrap), and an idle poll leaves no run directories behind.
func TestWorkerRPCNextMasksFactoryDir(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("bwrap arguments are Linux-only; the Seatbelt profile is tested in internal/worker")
	}
	sandboxFactory(t, "roles:\n  engineer: {command: \"true\"}\n"+maskOn)
	if _, err := worker.MaskPrefix(worker.MaskOpts{}); err != nil {
		t.Skipf("bwrap is unavailable on this host: %v", err)
	}
	// Idle poll: nothing queued, nothing left behind.
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 || !strings.Contains(out, `"claimed":null`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	for _, d := range []string{"runs", "artifacts"} {
		if ents, _ := os.ReadDir(filepath.Join(".factory", d)); len(ents) != 0 {
			t.Fatalf(".factory/%s is not empty after an idle poll: %v", d, ents)
		}
	}
	queue(t, "t1")
	var prefix []string
	old := workerRunHook
	t.Cleanup(func() { workerRunHook = old })
	workerRunHook = func(_ context.Context, s worker.Spec) (worker.Result, error) {
		prefix = s.Prefix
		return worker.Result{}, nil
	}
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	factory, _ := filepath.Abs(".factory")
	runDir := filepath.Join(factory, "runs", task(t, "t1").RunID)
	artDir := filepath.Join(factory, "artifacts", task(t, "t1").RunID)
	joined := strings.Join(prefix, " ")
	want := "--ro-bind " + factory + " " + factory + " --bind " + runDir + " " + runDir + " --bind " + artDir + " " + artDir + " --unsetenv"
	if !strings.Contains(joined, want) {
		t.Fatalf("the mask prefix lacks\n%s\nin\n%s", want, joined)
	}
}

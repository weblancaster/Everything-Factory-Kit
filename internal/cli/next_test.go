package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// fakeHarness puts a fake `name` binary first on PATH that records its argv and env.
func fakeHarness(t *testing.T, name string) string {
	t.Helper()
	bin := t.TempDir()
	rec := filepath.Join(bin, "record")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + rec + ".argv\nenv > " + rec + ".env\necho worker ran\n"
	if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return rec
}

func queue(t *testing.T, ids ...string) { t.Helper(); queueRole(t, "engineer", ids...) }

func queueRole(t *testing.T, role string, ids ...string) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		for _, id := range ids {
			if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: id, Role: role}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestNextSpawnsHarnessWithClaimRecord(t *testing.T) {
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	noop := func(context.Context, string, json.RawMessage, effect.ExecEnv) (json.RawMessage, error) {
		return nil, nil
	}
	_ = reg.Register(effect.Kind{Name: "git.merge_pr", Pack: "sdlc", Schema: []byte(`{}`), Execute: noop, Secrets: []string{"EFFECT_API_KEY"}})
	Register("next", Next(reg))
	Register("runs", Runs)
	Register("config", Config(reg))
	rec := fakeHarness(t, "pi")
	_ = os.MkdirAll(".factory", 0o755)
	cfg := "effects:\n  git.merge_pr: {enabled: true}\nroles:\n  engineer: {harness: pi, model: github-copilot/gpt-5.3-codex, effort: high, env_allow: [PATH, HOME]}\n"
	if err := os.WriteFile(".factory/efk.yaml", []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	Register("pending", Pending(reg))
	Register("apply", Apply(reg))
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
	queue(t, "t2", "t1")
	t.Setenv("EFFECT_API_KEY", "effect-secret")
	t.Setenv("OTHER_SECRET", "nope")
	c, out, e := run(t, nil, "next", "--role", "engineer")
	if c != 0 {
		t.Fatalf("%d %s", c, e)
	}
	var res struct {
		RunID  string `json:"run_id"`
		TaskID string `json:"task_id"`
		Code   int    `json:"code"`
	}
	if err := json.Unmarshal([]byte(out), &res); err != nil || res.TaskID != "t1" || res.Code != 0 {
		t.Fatalf("%q %v", out, err)
	}
	argv, _ := os.ReadFile(rec + ".argv")
	env, _ := os.ReadFile(rec + ".env")
	if !strings.Contains(string(argv), "--model\ngithub-copilot/gpt-5.3-codex\n--thinking\nhigh\n") {
		t.Fatalf("argv %s", argv)
	}
	if strings.Contains(string(env), "effect-secret") || strings.Contains(string(env), "OTHER_SECRET") || !strings.Contains(string(env), "EFK_RUN_ID="+res.RunID) || !strings.Contains(string(env), "EFK_ACTOR_HARNESS=pi") {
		t.Fatalf("env %s", env)
	}
	if !strings.Contains(string(env), filepath.Join(".factory", "runs", res.RunID, "gh-empty")+"\n") {
		t.Fatalf("worker gh config not isolated: %s", env)
	}
	var tok string
	for _, l := range strings.Split(string(env), "\n") {
		if v, ok := strings.CutPrefix(l, "EFK_WORKER_TOKEN="); ok {
			tok = v
		}
	}
	b, _ := store.Open(".factory", store.Options{}).Board(context.Background())
	tk := b.Tasks["t1"]
	if tok == "" || tk.WorkerTokenSHA256 != worker.TokenSHA(tok) || tk.RunID != res.RunID || tk.Status != "claimed" {
		t.Fatalf("%+v tok=%q", tk, tok)
	}
	capsule, err := os.ReadFile(filepath.Join(".factory", "runs", res.RunID, "capsule.md"))
	if err != nil || !strings.Contains(string(capsule), "# Task t1 (attempt 1)") {
		t.Fatal(err, string(capsule))
	}
	if log, _ := os.ReadFile(filepath.Join(".factory", "runs", res.RunID, "worker.log")); string(log) != "worker ran\n" {
		t.Fatalf("log %q", log)
	}
	if c, out, e := run(t, nil, "config", "at", res.RunID); c != 0 || !strings.Contains(out, "gpt-5.3-codex") {
		t.Fatalf("config at: %s %s", out, e)
	}
	var cl eventlog.RunData
	_ = store.Open(".factory", store.Options{}).Tail(context.Background(), 0, func(ev eventlog.Event) error {
		if ev.Type == "claimed" {
			_ = json.Unmarshal(ev.Data, &cl)
		}
		return nil
	})
	if cl.Model != "github-copilot/gpt-5.3-codex" || cl.Harness != "pi" || cl.ConfigSHA256 == "" || cl.WorkerTokenSHA256 == "" || strings.Contains(string(mustJSON(cl)), tok) {
		t.Fatalf("%+v", cl)
	}
	if c, out, _ := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatal(out)
	}
	if c, out, _ := run(t, nil, "next", "--role", "engineer"); c != 0 || strings.TrimSpace(out) != `{"claimed":null}` {
		t.Fatalf("empty queue: %s", out)
	}
	if c, out, e := run(t, nil, "runs", "--by", "model"); c != 0 || strings.TrimSpace(out) != `{"model":"github-copilot/gpt-5.3-codex","runs":2}` {
		t.Fatalf("runs: %q %s", out, e)
	}
}

func TestNextRefusesSecretAndNoCommand(t *testing.T) {
	t.Chdir(t.TempDir())
	Register("next", Next(effect.NewRegistry()))
	_ = os.MkdirAll(".factory", 0o755)
	_ = os.WriteFile(".factory/efk.yaml", []byte("roles:\n  engineer: {model: x}\n"), 0o644)

	queue(t, "t1")
	if c, _, e := run(t, nil, "next", "--role", "engineer"); c == 0 || !strings.Contains(e, "WORKER_NO_COMMAND") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, nil, "next", "--role", "ghost"); c == 0 || !strings.Contains(e, "ROLE_NOT_FOUND") {
		t.Fatalf("%d %s", c, e)
	}
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }

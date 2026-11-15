package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// withTTY pins the approver's stdin-TTY answer for the test.
func withTTY(t *testing.T, tty bool) {
	t.Helper()
	old := approver
	approver = approve.Local{StdinTTY: func() bool { return tty }}
	t.Cleanup(func() { approver = old })
}

// token returns the confirm token `efk pending` shows for item id.
func token(t *testing.T, id string) string {
	t.Helper()
	c, out, e := run(t, nil, "pending")
	if c != 0 {
		t.Fatalf("pending: %s", e)
	}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		var it struct{ ID, Token string }
		if json.Unmarshal([]byte(line), &it) == nil && it.ID == id {
			return it.Token
		}
	}
	t.Fatalf("no pending %s in %q", id, out)
	return ""
}

const cfgV1 = `name: demo
roles:
  engineer:
    model: openai/gpt-5.3-codex
  reviewer:
    checks: engineer
    model: claude-sonnet-5.5
gates:
  commands:
    test: go test ./...
`

func setup(t *testing.T, cfg string) {
	t.Helper()
	t.Chdir(t.TempDir())
	t.Setenv("EFK_RUN_ID", "")
	withTTY(t, false)
	if err := os.MkdirAll(".factory", 0o755); err != nil {
		t.Fatal(err)
	}
	writeCfg(t, cfg)
	reg := effect.NewRegistry()
	Register("config", Config(reg))
	Register("apply", Apply(reg))
	Register("pending", Pending(reg))
	Register("approve", Approve)
}

func writeCfg(t *testing.T, cfg string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(".factory", "efk.yaml"), []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestConfigVerbs(t *testing.T) {
	setup(t, cfgV1)
	if c, out, e := run(t, nil, "config", "check"); c != 0 || !strings.Contains(out, `"ok":true`) || !strings.Contains(e, "CONFIG_PENDING:") {
		t.Fatalf("check: %d %s %s", c, out, e)
	}
	if c, out, _ := run(t, nil, "config", "diff"); c != 0 || !strings.Contains(out, `{"path":"gates.commands.test","from":null,"to":"go test ./..."}`) {
		t.Fatalf("diff: %s", out)
	}
	c, out, e := run(t, map[string]string{"EFK_SET_ROLES__ENGINEER__MODEL": "openai/gpt-6"}, "config", "show", "--effective", "--sources")
	if c != 0 || !strings.Contains(out, "roles.engineer.model\topenai/gpt-6\tenv\n") || !strings.Contains(e, "override env:roles.engineer.model=openai/gpt-6") {
		t.Fatalf("sources: %d %s %s", c, out, e)
	}
	if !strings.Contains(out, "retries.max_attempts\t2\tdefault\n") || strings.Contains(out, "gates.commands") {
		t.Fatalf("never applied → safety keys are defaults: %s", out)
	}
	if c, _, e := run(t, map[string]string{"EFK_SET_GATES__COMMANDS__TEST": "true"}, "config", "show"); c == 0 || !strings.Contains(e, "CONFIG_OVERRIDE_FORBIDDEN") {
		t.Fatalf("%d %s", c, e)
	}
	t.Setenv("EFK_SET_GATES__COMMANDS__TEST", "")
	os.Unsetenv("EFK_SET_GATES__COMMANDS__TEST")
	os.Unsetenv("EFK_SET_ROLES__ENGINEER__MODEL")
	if c, out, _ := run(t, nil, "config", "show"); c != 0 || !strings.Contains(out, "model: claude-sonnet-5.5") {
		t.Fatalf("show: %s", out)
	}
	if c, out, _ := run(t, nil, "config", "docs"); c != 0 || !strings.HasPrefix(out, "# Config reference") {
		t.Fatal("docs")
	}
	writeCfg(t, cfgV1+"  modle: x\n")
	if c, _, e := run(t, nil, "config", "check"); c == 0 || !strings.Contains(e, `unknown key \"modle\"`) {
		t.Fatalf("%d %s", c, e)
	}
	writeCfg(t, strings.Replace(cfgV1, "claude-sonnet-5.5", "openai/gpt-5.5", 1))
	if c, _, e := run(t, nil, "config", "check"); c == 0 || !strings.Contains(e, "CONFIG_CHECKER_NOT_INDEPENDENT") {
		t.Fatalf("%d %s", c, e)
	}
	if c, _, e := run(t, nil, "config", "bogus"); c != 2 || !strings.Contains(e, "USAGE") {
		t.Fatal(e)
	}
}

func TestApply(t *testing.T) {
	setup(t, cfgV1)
	tok := token(t, "config")
	if c, _, e := run(t, map[string]string{"EFK_RUN_ID": "r1"}, "apply", "--confirm", tok, "--quote", "ok"); c == 0 || !strings.Contains(e, "APPROVAL_FROM_WORKER") {
		t.Fatalf("worker: %d %s", c, e)
	}
	t.Setenv("EFK_RUN_ID", "")
	if c, _, e := run(t, nil, "apply", "--confirm", tok); c == 0 || !strings.Contains(e, "APPROVAL_QUOTE_REQUIRED") {
		t.Fatalf("no quote: %d %s", c, e)
	}
	writeCfg(t, strings.Replace(cfgV1, "go test ./...", "echo skip", 1)) // agent edits after the human looked
	if c, _, e := run(t, nil, "apply", "--confirm", tok, "--quote", "apply it"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatalf("stale: %d %s", c, e)
	}
	writeCfg(t, cfgV1)
	c, out, e := run(t, nil, "apply", "--confirm", tok, "--quote", "apply it")
	if c != 0 || !strings.Contains(out, `"changes":`) {
		t.Fatalf("apply: %d %s %s", c, out, e)
	}
	if c, out, e := run(t, nil, "config", "diff"); c != 0 || out != "" || strings.Contains(e, "CONFIG_PENDING") {
		t.Fatalf("after apply: %q %q", out, e)
	}
	if c, out, _ := run(t, nil, "apply"); c != 0 || !strings.Contains(out, `"changes":0`) {
		t.Fatalf("no-op apply: %s", out)
	}
	// the approval proof is in the hash-chained log
	var data eventlog.ConfigData
	_ = eventlog.ReadFrom(context.Background(), ".factory/events.jsonl", 0, "", 0, func(ev eventlog.Event, _ int64) error {
		if ev.Type == "config_applied" {
			_ = json.Unmarshal(ev.Data, &data)
		}
		return nil
	})
	if data.ApprovedVia != "chat" || data.Quote != "apply it" || data.Confirm != tok {
		t.Fatalf("%+v", data)
	}
	// operational edit: no apply needed; safety edit: pending + old value stays effective
	writeCfg(t, strings.Replace(strings.Replace(cfgV1, "gpt-5.3-codex", "gpt-6", 1), "go test ./...", "echo skip", 1))
	_, out, e = run(t, nil, "config", "show", "--effective", "--sources")
	if !strings.Contains(out, "roles.engineer.model\topenai/gpt-6\tfile") || !strings.Contains(out, "gates.commands.test\tgo test ./...\tapplied") ||
		!strings.Contains(e, "CONFIG_PENDING: 1 safety changes") {
		t.Fatalf("%s %s", out, e)
	}
}

func TestConfigAt(t *testing.T) {
	setup(t, cfgV1)
	blobs := eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}
	s := store.Open(".factory", store.Options{})
	ctx := context.Background()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t1", PlanID: "p"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	// claimed carries the config record (ClaimFields); emitted here by hand until M4b spawns workers
	file, err := config.Load(".factory/efk.yaml", config.Options{})
	if err != nil {
		t.Fatal(err)
	}
	eff, _, _ := config.Effective(file, nil, nil)
	d, err := config.ClaimFields(eff, "", nil, "engineer", blobs)
	if err != nil {
		t.Fatal(err)
	}
	d.TaskID, d.RunID = "t1", "run-1"
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("claimed", d)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(ctx)
	if c, out, e := run(t, nil, "config", "at", "run-1"); c != 0 || !strings.Contains(out, "model: openai/gpt-5.3-codex") {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if c, _, e := run(t, nil, "config", "at", "nope"); c == 0 || !strings.Contains(e, "RUN_NOT_FOUND") {
		t.Fatal(e)
	}
}

func TestApproveEffect(t *testing.T) {
	setup(t, cfgV1)
	reg := effect.NewRegistry()
	reg.Blobs = eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}
	noop := func(context.Context, string, json.RawMessage, effect.ExecEnv) (json.RawMessage, error) {
		return nil, nil
	}
	if err := reg.Register(effect.Kind{Name: "social.post", Reversibility: effect.Irreversible, Schema: []byte(`{}`), Execute: noop}); err != nil {
		t.Fatal(err)
	}
	s := store.Open(".factory", store.Options{})
	ctx := context.Background()
	facts := func(_ context.Context, b board.Board) (policy.Facts, error) { return policy.Facts{Board: b}, nil }
	v, err := effect.Propose(ctx, s, reg, &policy.Engine{}, facts, store.Meta{Actor: eventlog.Actor{Kind: "agent", ID: "w"}},
		policy.Proposal{EffectID: "e1", Kind: "social.post", Params: json.RawMessage(`{}`)})
	_ = s.Close(ctx)
	if err != nil || !v.NeedsYes {
		t.Fatalf("%v %+v", err, v)
	}
	tok := token(t, "effect:e1")
	if c, _, e := run(t, nil, "approve", "effect:e1", "--confirm", "00000000", "--quote", "post it"); c == 0 || !strings.Contains(e, "APPROVAL_STALE") {
		t.Fatal(e)
	}
	if c, out, e := run(t, nil, "approve", "effect:e1", "--confirm", tok, "--quote", "post it"); c != 0 || !strings.Contains(out, `"approved":"effect:e1"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if c, _, e := run(t, nil, "approve", "effect:e1", "--confirm", tok, "--quote", "again"); c == 0 || !strings.Contains(e, "EFFECT_UNKNOWN") {
		t.Fatal(e)
	}
}

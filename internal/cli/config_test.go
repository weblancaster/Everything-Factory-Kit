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
	c, out, e := run(t, map[string]string{"EFK_RUN_ID": unset}, "pending")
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
	Register("approve", Approve(reg))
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

// selfRig proposes effect e1 of kind k (reversibility rev) on a fresh .factory and returns the registry.
func selfRig(t *testing.T, cfg string, rev effect.Reversibility) *effect.Registry {
	t.Helper()
	setup(t, cfg)
	reg := effect.NewRegistry()
	reg.Blobs = eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}
	noop := func(context.Context, string, json.RawMessage, effect.ExecEnv) (json.RawMessage, error) {
		return nil, nil
	}
	recon := func(context.Context, string, effect.ExecEnv) (bool, json.RawMessage, error) { return true, nil, nil }
	if err := reg.Register(effect.Kind{Name: "k", Reversibility: rev, Schema: []byte(`{}`), Execute: noop, Reconcile: recon}); err != nil {
		t.Fatal(err)
	}
	Register("approve", Approve(reg))
	Register("config", Config(reg))
	Register("apply", Apply(reg))
	Register("pending", Pending(reg))
	Register("effects", Effects(reg))
	Register("approvals", Approvals)
	s := store.Open(".factory", store.Options{})
	ctx := context.Background()
	facts := func(_ context.Context, b board.Board) (policy.Facts, error) { return policy.Facts{Board: b}, nil }
	// a HUMAN-tier task, so even reversible effects need a yes
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "u"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", PlanID: "p", Tier: "HUMAN"}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"e1", "e2"} {
		v, err := effect.Propose(ctx, s, reg, &policy.Engine{}, facts, store.Meta{Actor: eventlog.Actor{Kind: "agent", ID: "r1"}},
			policy.Proposal{EffectID: id, Kind: "k", Params: json.RawMessage(`{}`), Task: board.Task{TaskID: "t1"}})
		if err != nil || !v.NeedsYes {
			t.Fatal(err, v)
		}
	}
	_ = s.Close(ctx)
	return reg
}

const why = "tests pass, the checker approved and this only relabels an issue"

var (
	workerEnv = map[string]string{"EFK_RUN_ID": "r1", "EFK_MODEL": "openai/gpt-6"}
	human     = map[string]string{"EFK_RUN_ID": unset, "EFK_MODEL": ""}
)

// User decision 2026-11-15: an agent self-approves a reversible effect with a justification.
func TestSelfApproveReversible(t *testing.T) {
	selfRig(t, cfgV1, effect.Reversible)
	c, out, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why)
	if c != 0 || !strings.Contains(out, `"approved_via":"self"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if c, _, e := run(t, workerEnv, "approve", "effect:e2", "--justify", why); c == 0 || !strings.Contains(e, "JUSTIFICATION_REUSED") {
		t.Fatalf("reuse: %s", e)
	}
	if c, _, e := run(t, workerEnv, "approve", "effect:e2", "--justify", "fine"); c == 0 || !strings.Contains(e, "JUSTIFICATION_TOO_SHORT") {
		t.Fatalf("short: %s", e)
	}
	if c, _, e := run(t, human, "approve", "effect:e2", "--justify", why+" again"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatalf("a human must use --confirm: %s", e)
	}
	_, out, _ = run(t, human, "pending")
	if !strings.Contains(out, `"self_approved":true`) || !strings.Contains(out, why) {
		t.Fatalf("pending: %s", out)
	}
	_, out, _ = run(t, human, "effects", "--list")
	if !strings.Contains(out, `"effect":"e1"`) || !strings.Contains(out, why) {
		t.Fatalf("effects: %s", out)
	}
	c, out, e = run(t, human, "approvals", "--self")
	if c != 0 || !strings.Contains(out, `"run":"r1"`) || !strings.Contains(out, `"model":"openai/gpt-6"`) || !strings.Contains(out, `"kind":"k"`) || !strings.Contains(out, why) {
		t.Fatalf("approvals: %d %s %s", c, out, e)
	}
}

// Self-approval of irreversible/financial is off by default and only `efk apply` turns it on.
func TestSelfApproveIrreversibleNeedsApply(t *testing.T) {
	selfRig(t, cfgV1+"approvals:\n  self_approve: {irreversible: true}\n", effect.Irreversible)
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c == 0 || !strings.Contains(e, "SELF_APPROVE_DISABLED") {
		t.Fatalf("file alone must not enable it: %s", e)
	}
	tok := token(t, "config")
	if c, _, e := run(t, human, "apply", "--confirm", tok, "--quote", "apply it"); c != 0 {
		t.Fatal(e)
	}
	if c, out, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c != 0 {
		t.Fatalf("%s %s", out, e)
	}
}

func TestSelfApproveFinancialPerKindOverride(t *testing.T) {
	selfRig(t, cfgV1+"effects:\n  k: {self_approve: \"true\"}\n", effect.Financial)
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c == 0 || !strings.Contains(e, "SELF_APPROVE_DISABLED") {
		t.Fatalf("%s", e)
	}
	tok := token(t, "config")
	if c, _, e := run(t, human, "apply", "--confirm", tok, "--quote", "apply it"); c != 0 {
		t.Fatal(e)
	}
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c != 0 {
		t.Fatal(e)
	}
}

// Self-approval never bypasses policy: the killswitch still denies at execute.
func TestSelfApprovedStillPolicyChecked(t *testing.T) {
	reg := selfRig(t, cfgV1+"approvals:\n  self_approve: {irreversible: true}\n", effect.Irreversible)
	_ = reg
	tok := token(t, "config")
	_, _, _ = run(t, human, "apply", "--confirm", tok, "--quote", "apply it")
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c != 0 {
		t.Fatal(e)
	}
	s := store.Open(".factory", store.Options{})
	defer s.Close(context.Background())
	_ = s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "agent", ID: "r1"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("killswitch_engaged", eventlog.KillswitchData{Reason: "stop"})
		return err
	})
	facts := func(_ context.Context, b board.Board) (policy.Facts, error) { return policy.Facts{Board: b}, nil }
	err := effect.Execute(context.Background(), s, reg, &policy.Engine{}, facts, store.Meta{Actor: eventlog.Actor{Kind: "agent", ID: "r1"}}, "e1")
	if err == nil || !strings.Contains(err.Error(), "POLICY_DENIED") {
		t.Fatalf("killswitch ignored for a self-approved effect: %v", err)
	}
}

// First run: plain `efk apply` previews (what, token, next step) and changes nothing.
func TestApplyWithoutConfirmPreviews(t *testing.T) {
	setup(t, cfgV1)
	tok := token(t, "config")
	c, out, e := run(t, nil, "apply")
	if c != 0 || !strings.Contains(out, `"token":"`+tok+`"`) || !strings.Contains(out, "efk apply --confirm "+tok) || !strings.Contains(out, `"applied":false`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if c, out, _ := run(t, nil, "config", "diff"); c != 0 || out == "" {
		t.Fatal("preview applied the config")
	}
}

// setTaskAutoApprove records the human's per-task auto-approve flag on t1.
func setTaskAutoApprove(t *testing.T, enabled bool, ceiling string) {
	t.Helper()
	s := store.Open(".factory", store.Options{})
	defer s.Close(context.Background())
	err := s.Mutate(context.Background(), store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "u"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("task_auto_approve_set", eventlog.AutoApproveData{TaskRef: eventlog.TaskRef{TaskID: "t1", PlanID: "p"}, Enabled: enabled, Ceiling: ceiling})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func applySelfCfg(t *testing.T) {
	t.Helper()
	if c, _, e := run(t, human, "apply", "--confirm", token(t, "config"), "--quote", "apply it"); c != 0 {
		t.Fatal(e)
	}
}

const globalOff = "approvals:\n  self_approve: {reversible: false}\n"

func TestSelfApproveTaskOverrideAllowed(t *testing.T) {
	selfRig(t, cfgV1+globalOff, effect.Reversible)
	applySelfCfg(t)
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c == 0 || !strings.Contains(e, "SELF_APPROVE_DISABLED") {
		t.Fatalf("global off, no flag: %s", e)
	}
	setTaskAutoApprove(t, true, "")
	_, out, _ := run(t, human, "pending")
	if strings.Contains(out, `"self_approve_reason"`) {
		t.Fatalf("nothing self-approved yet: %s", out)
	}
	c, out, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why)
	if c != 0 || !strings.Contains(out, `"approved_via":"self"`) {
		t.Fatalf("%d %s %s", c, out, e)
	}
	_, out, _ = run(t, human, "pending")
	if !strings.Contains(out, `"self_approve_reason":"task_override"`) {
		t.Fatalf("pending: %s", out)
	}
	_, out, _ = run(t, human, "approvals", "--self")
	if !strings.Contains(out, `"reason":"task_override"`) {
		t.Fatalf("approvals: %s", out)
	}
}

func TestSelfApproveTaskOverrideAboveCeiling(t *testing.T) {
	selfRig(t, cfgV1, effect.Irreversible)
	setTaskAutoApprove(t, true, "reversible")
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c == 0 || !strings.Contains(e, "SELF_APPROVE_DISABLED") {
		t.Fatalf("above ceiling: %s", e)
	}
	setTaskAutoApprove(t, true, "irreversible")
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c != 0 {
		t.Fatalf("within ceiling: %s", e)
	}
}

func TestSelfApproveTaskOverrideKindFalseWins(t *testing.T) {
	selfRig(t, cfgV1+"effects:\n  k: {self_approve: \"false\"}\n", effect.Reversible)
	tok := token(t, "config")
	if c, _, e := run(t, human, "apply", "--confirm", tok, "--quote", "apply it"); c != 0 {
		t.Fatal(e)
	}
	setTaskAutoApprove(t, true, "financial")
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c == 0 || !strings.Contains(e, "SELF_APPROVE_DISABLED") {
		t.Fatalf("per-kind false must win: %s", e)
	}
}

func TestSelfApproveTaskOverrideOffRefused(t *testing.T) {
	selfRig(t, cfgV1+globalOff, effect.Reversible)
	applySelfCfg(t)
	setTaskAutoApprove(t, true, "")
	setTaskAutoApprove(t, false, "")
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c == 0 || !strings.Contains(e, "SELF_APPROVE_DISABLED") {
		t.Fatalf("flag off: %s", e)
	}
}

func TestSelfApproveGlobalOnReasonConfig(t *testing.T) {
	selfRig(t, cfgV1, effect.Reversible)
	if c, _, e := run(t, workerEnv, "approve", "effect:e1", "--justify", why); c != 0 {
		t.Fatal(e)
	}
	_, out, _ := run(t, human, "pending")
	if !strings.Contains(out, `"self_approve_reason":"config"`) {
		t.Fatalf("pending: %s", out)
	}
}

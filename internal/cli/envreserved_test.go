package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// efk apply refuses a reserved name in env_allow and records nothing (AC-W7-5).
func TestApplyRefusesReservedEnv(t *testing.T) {
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	Register("apply", Apply(reg))
	_ = os.MkdirAll(".factory", 0o755)
	_ = os.WriteFile(".factory/efk.yaml", []byte("roles:\n  engineer: {harness: pi, model: a/b, env_allow: [PATH, HOME, LD_PRELOAD]}\n"), 0o644)
	c, _, e := run(t, nil, "apply")
	if c == 0 || !strings.Contains(e, `"error_code":"ENV_ALLOW_RESERVED"`) || !strings.Contains(e, "LD_PRELOAD is reserved (LD_*: ") {
		t.Fatalf("%d %s", c, e)
	}
	if b, _ := store.Open(".factory", store.Options{}).Board(context.Background()); b.ConfigSHA256 != "" {
		t.Fatalf("applied %s", b.ConfigSHA256)
	}
}

// efk config check refuses a reserved name (AC-W7-5).
func TestConfigCheckRefusesReservedEnv(t *testing.T) {
	setup(t, strings.Replace(cfgV1, "    model: openai/gpt-5.3-codex\n", "    model: openai/gpt-5.3-codex\n    env_allow: [PATH, GIT_SSH_COMMAND]\n", 1))
	c, _, e := run(t, nil, "config", "check")
	if c == 0 || errCode(e) != "ENV_ALLOW_RESERVED" || !strings.Contains(e, "GIT_SSH_COMMAND is reserved (GIT_SSH_COMMAND: ") {
		t.Fatalf("%d %s", c, e)
	}
}

// efk config schema --json is strict like config set: it still exits 0 (the form shows the error),
// but valid is false and error carries ENV_ALLOW_RESERVED with the entry's reason (AC-W7-5).
func TestConfigSchemaRefusesReservedEnv(t *testing.T) {
	setup(t, strings.Replace(cfgV1, "    model: openai/gpt-5.3-codex\n", "    model: openai/gpt-5.3-codex\n    env_allow: [PATH, NODE_OPTIONS]\n", 1))
	c, out, e := run(t, nil, "config", "schema", "--json")
	var r struct {
		Valid bool   `json:"valid"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil || c != 0 || r.Valid ||
		!strings.Contains(r.Error, "ENV_ALLOW_RESERVED") || !strings.Contains(r.Error, "NODE_OPTIONS is reserved (NODE_OPTIONS: ") {
		t.Fatalf("%d %s %s (%v)", c, out, e, err)
	}
}

// efk config set refuses a new reserved name, and refuses an edit of an unrelated key while
// efk.yaml still lists one; efk.yaml is untouched both times (AC-W7-5).
func TestConfigSetRefusesReservedEnv(t *testing.T) {
	setup(t, cfgSet)
	old := configStdin
	defer func() { configStdin = old }()
	withReserved := strings.Replace(cfgSet, "    model: openai/gpt-5.3-codex\n", "    model: openai/gpt-5.3-codex\n    env_allow: [PATH, NODE_OPTIONS]\n", 1)
	configStdin = strings.NewReader(withReserved)
	before := readCfg(t)
	c, _, e := run(t, nil, "config", "set", "--yaml", "-")
	if c == 0 || errCode(e) != "ENV_ALLOW_RESERVED" || !strings.Contains(e, "NODE_OPTIONS is reserved (NODE_OPTIONS: ") || !bytes.Equal(before, readCfg(t)) {
		t.Fatalf("%d %s", c, e)
	}
	writeCfg(t, withReserved)
	before = readCfg(t)
	c, _, e = run(t, nil, "config", "set", "limits.max_workers", "2")
	if c == 0 || errCode(e) != "ENV_ALLOW_RESERVED" || !strings.Contains(e, "in efk.yaml first (efk config set refuses any edit while one is listed)") || !bytes.Equal(before, readCfg(t)) {
		t.Fatalf("%d %s", c, e)
	}
}

// A factory an older efk applied lists reserved names in both .factory/efk.yaml and the applied
// baseline. It keeps working (owner decision D-1): efk next drops the names and warns once per
// normalized name, only when it spawns a worker; overview, diagnostics and upgrade check succeed
// (upgrade check warns); efk apply and efk config check refuse (AC-W7-4, AC-W7-6).
func TestReservedEnvSoftLoad(t *testing.T) {
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	for v, f := range map[string]VerbFunc{"next": Next(reg), "overview": Overview(reg), "apply": Apply(reg), "config": Config(reg)} {
		Register(v, f)
	}
	rec := fakeHarness(t, "pi")
	cfg := "roles:\n  engineer: {harness: pi, model: a/b, env_allow: [PATH, HOME, GH_TOKEN, EFK_FAKE, gh_token]}\n"
	_ = os.MkdirAll(".factory", 0o755)
	if err := os.WriteFile(".factory/efk.yaml", []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	old, err := config.Parse("efk.yaml", []byte(cfg), config.Options{})
	if err != nil {
		t.Fatal(err)
	}
	sha, err := eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}.Put(config.SafetyBlob(old))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("config_applied", eventlog.ConfigData{ConfigSHA256: sha, Changes: 1})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(ctx)
	t.Setenv("GH_TOKEN", "ghp-secret")
	t.Setenv("EFK_FAKE", "spoof")
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 || e != "" {
		t.Fatalf("empty poll: %d %s %s", c, out, e)
	}
	queue(t, "t1")
	c, out, e := run(t, nil, "next", "--role", "engineer")
	if c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if n := strings.Count(e, "ENV_ALLOW_RESERVED: "); n != 2 ||
		!strings.Contains(e, "ENV_ALLOW_RESERVED: roles.engineer.env_allow: GH_TOKEN not passed to the worker (GH_*: ") ||
		!strings.Contains(e, "ENV_ALLOW_RESERVED: roles.engineer.env_allow: EFK_FAKE not passed to the worker (EFK_*: ") ||
		!strings.Contains(e, "; make sure efk.yaml no longer lists it, then run efk apply\n") {
		t.Fatalf("stderr: %s", e)
	}
	env, _ := os.ReadFile(rec + ".env")
	if strings.Contains(string(env), "ghp-secret") || strings.Contains(string(env), "EFK_FAKE") || !strings.Contains(string(env), "EFK_RUN_ID=") {
		t.Fatalf("env %s", env)
	}
	if c, out, e := run(t, nil, "overview", "--json"); c != 0 {
		t.Fatalf("overview: %d %s %s", c, out, e)
	}
	want(t, RunDiagnostics(".factory", reg), "config", diagOK)
	root, _ := os.Getwd()
	c, r, raw := runUpgrade(t, writeReg(t, root))
	if c != 0 || r.Status != "warn" || r.Factories[0].Verdict != "warn" ||
		r.Factories[0].Detail != "ENV_ALLOW_RESERVED: roles.engineer.env_allow: GH_TOKEN, roles.engineer.env_allow: EFK_FAKE, roles.engineer.env_allow: gh_token; remove them from efk.yaml, then efk apply" {
		t.Fatalf("upgrade check: %d %s", c, raw)
	}
	for _, args := range [][]string{{"apply"}, {"config", "check"}} {
		if c, _, e := run(t, nil, args...); c == 0 || errCode(e) != "ENV_ALLOW_RESERVED" {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
}

package cli

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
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

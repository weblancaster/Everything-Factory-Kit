package cli

import (
	"context"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
)

// `config set sandbox.mask_credentials true` writes the file and reports one safety change that
// waits for `efk apply` (the token pending lists is the one set reports).
func TestConfigSetSandboxMaskCredentials(t *testing.T) {
	setupApplied(t, cfgSet)
	c, out, e := run(t, nil, "config", "set", "sandbox.mask_credentials", "true")
	if c != 0 {
		t.Fatal(e)
	}
	o := parseSet(t, out)
	if !o.Written || o.Safety != 1 || o.Operat != 0 || o.Pending != 1 || o.ApplyToken == "" ||
		len(o.Diff) != 1 || o.Diff[0].Key != "sandbox.mask_credentials" || o.Diff[0].Class != config.Safety {
		t.Fatalf("%+v", o)
	}
	if got := string(readCfg(t)); !strings.Contains(got, "sandbox:\n  mask_credentials: true\n") {
		t.Fatalf("file:\n%s", got)
	}
	if tok := token(t, "config"); tok != o.ApplyToken {
		t.Fatalf("pending token %s, set reported %s", tok, o.ApplyToken)
	}
}

// The effective value (config.Effective(file, applied, nil), as next and verify read it) moves
// only on `efk apply`: file true unapplied → off; applied → on; file reverted unapplied → still on.
func TestSandboxMaskEffectiveFromApplied(t *testing.T) {
	setupApplied(t, cfgSet)
	effective := func() (*config.Config, bool) {
		t.Helper()
		e := &cfgEnv{dir: ".factory", reg: effect.NewRegistry()}
		file, applied, _, err := e.load(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		eff, _, err := config.Effective(file, applied, nil)
		if err != nil {
			t.Fatal(err)
		}
		return file, eff.MaskCredentials()
	}
	set := func(v string) {
		t.Helper()
		if c, _, e := run(t, nil, "config", "set", "sandbox.mask_credentials", v); c != 0 {
			t.Fatal(e)
		}
	}
	if _, on := effective(); on {
		t.Fatal("default must be off")
	}
	set("true")
	if _, on := effective(); on {
		t.Fatal("file true but not applied: effective must stay off")
	}
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config"), "--quote", "apply it"); c != 0 {
		t.Fatal(e)
	}
	if _, on := effective(); !on {
		t.Fatal("applied true: effective must be on")
	}
	set("false")
	file, on := effective()
	if !on {
		t.Fatal("file reverted to false but not applied: effective must stay on")
	}
	// Safety key: neither --set nor EFK_SET_* can switch it off for one run.
	for _, ov := range []struct{ sets, env []string }{
		{sets: []string{"sandbox.mask_credentials=false"}},
		{env: []string{"EFK_SET_SANDBOX__MASK_CREDENTIALS=false"}},
	} {
		if _, err := config.ParseOverrides(ov.sets, ov.env, file); err == nil || !strings.Contains(err.Error(), "CONFIG_OVERRIDE_FORBIDDEN") {
			t.Fatalf("%+v: %v", ov, err)
		}
	}
}

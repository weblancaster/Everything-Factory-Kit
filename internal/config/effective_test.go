package config

import "testing"

func mustParse(t *testing.T, s string) *Config {
	t.Helper()
	c, err := Parse("efk.yaml", []byte(s), Options{})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestEffective(t *testing.T) {
	applied := mustParse(t, good+"gates:\n  commands: {test: go test ./...}\n")
	file := mustParse(t, "roles:\n  engineer: {model: openai/gpt-6}\n  reviewer: {checks: engineer, model: gemini-3}\ngates:\n  commands: {test: \"true\"}\n")
	eff, src, err := Effective(file, applied, nil)
	if err != nil {
		t.Fatal(err)
	}
	if eff.Gates.Commands["test"] != "go test ./..." || src["gates.commands.test"] != SrcApplied {
		t.Fatalf("safety key must come from applied: %v %s", eff.Gates.Commands, src["gates.commands.test"])
	}
	if eff.Roles["engineer"].Model != "openai/gpt-6" || src["roles.engineer.model"] != SrcFile {
		t.Fatal("producer model is operational")
	}
	if eff.Roles["reviewer"].Model != "claude-sonnet-5.5" {
		t.Fatalf("checker model is safety: %s", eff.Roles["reviewer"].Model)
	}
	if eff.Retries.MaxAttempts != 3 || eff.Limits.MinFreeDiskMB != 2048 || eff.Limits.MaxWorkers != 1 || src["limits.max_workers"] != SrcDefault || src["limits.min_free_disk_mb"] != SrcDefault {
		t.Fatalf("%+v %v", eff, src)
	}
	dropped := mustParse(t, "roles:\n  engineer: {model: openai/gpt-6}\n  reviewer: {model: openai/gpt-6}\n")
	if e, _, _ := Effective(dropped, applied, nil); e.Roles["reviewer"].Model != "claude-sonnet-5.5" {
		t.Fatal("dropping checks: in the file must not unlock the checker's model")
	}
	none, _, _ := Effective(file, nil, nil)
	if none.Retries.MaxAttempts != 2 || none.Gates.Commands != nil {
		t.Fatal("never applied → safety keys are schema defaults")
	}
}

func TestEffectiveMaskCredentials(t *testing.T) {
	on := mustParse(t, "sandbox:\n  mask_credentials: true\n")
	off := mustParse(t, "sandbox:\n  mask_credentials: false\n")
	for _, c := range []struct {
		name          string
		file, applied *Config
		want          bool
	}{
		{"default", mustParse(t, ""), nil, false},
		{"file only", on, nil, false},
		{"applied", on, on, true},
		{"file reverted", off, on, true},
		{"applied off", on, off, false},
	} {
		eff, src, err := Effective(c.file, c.applied, nil)
		if err != nil {
			t.Fatal(err)
		}
		if eff.MaskCredentials() != c.want {
			t.Errorf("%s: got %v want %v (source %s)", c.name, eff.MaskCredentials(), c.want, src["sandbox.mask_credentials"])
		}
	}
	if (*Config)(nil).MaskCredentials() {
		t.Fatal("nil config must be off")
	}
}

func TestOverrides(t *testing.T) {
	c := mustParse(t, good)
	ov, err := ParseOverrides([]string{"limits.lock_wait_ms=5000"}, []string{"EFK_SET_ROLES__ENGINEER__MODEL=x", "HOME=/h"}, c)
	if err != nil || len(ov) != 2 || ov[0].String() != "env:roles.engineer.model=x" || ov[1].Value != 5000 {
		t.Fatalf("%v %v", ov, err)
	}
	eff, src, _ := Effective(c, nil, ov)
	if eff.Roles["engineer"].Model != "x" || src["roles.engineer.model"] != SrcEnv || eff.Limits.LockWaitMS != 5000 {
		t.Fatalf("%+v %v", eff.Roles, src)
	}
	if _, err := ParseOverrides(nil, []string{"EFK_SET_GATES__COMMANDS__TEST=true"}, c); err == nil {
		t.Fatal("safety override")
	} else if c, _ := code(t, err); c != "CONFIG_OVERRIDE_FORBIDDEN" {
		t.Fatal(c)
	}
	if _, err := ParseOverrides([]string{"roles.reviewer.model=gpt"}, nil, c); err == nil {
		t.Fatal("checker model override must be forbidden")
	}
	if _, err := ParseOverrides([]string{"x"}, nil, c); err == nil {
		t.Fatal("usage")
	} else if c, _ := code(t, err); c != "USAGE" {
		t.Fatal(c)
	}
}

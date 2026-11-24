package cli

import (
	"reflect"
	"testing"
)

// clearHarnessEnv blanks every key harness.Detect reads; tests may run inside Claude Code or Hermes.
func clearHarnessEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{"CLAUDECODE", "HERMES_HOME", "PI_MODEL", "PI_CODING_AGENT", "AI_AGENT"} {
		t.Setenv(k, "")
	}
}

func TestCallerHarness(t *testing.T) {
	clearHarnessEnv(t)
	if got := callerHarness(); got != "" {
		t.Fatalf("got %q want empty", got)
	}
	t.Setenv("HERMES_HOME", "/tmp/h")
	if got := callerHarness(); got != "hermes" {
		t.Fatalf("got %q want hermes", got)
	}
}

func TestPreferCaller(t *testing.T) {
	if got := preferCaller(nil, "hermes"); !reflect.DeepEqual(got, []string{"hermes"}) {
		t.Fatal(got)
	}
	if got := preferCaller([]string{"codex"}, "hermes"); !reflect.DeepEqual(got, []string{"codex"}) {
		t.Fatal("explicit answer must win:", got)
	}
	if got := preferCaller(nil, ""); got != nil {
		t.Fatal(got)
	}
}

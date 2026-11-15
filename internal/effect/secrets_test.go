package effect

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

type call struct {
	name string
	args []string
}

func fakeRunner(out string, err error, got *[]call) Runner {
	return func(_ context.Context, name string, args ...string) (string, error) {
		*got = append(*got, call{name, args})
		return out, err
	}
}

func TestKeychainDarwin(t *testing.T) {
	var calls []call
	k := KeychainSource{GOOS: "darwin", Run: fakeRunner("tok\n", nil, &calls)}
	v, err := k.Get("GH_MERGE_TOKEN")
	want := []call{{"security", []string{"find-generic-password", "-s", "efk", "-a", "GH_MERGE_TOKEN", "-w"}}}
	if err != nil || v != "tok" || !reflect.DeepEqual(calls, want) {
		t.Fatalf("%q %v %+v", v, err, calls)
	}
}

func TestKeychainLinux(t *testing.T) {
	var calls []call
	k := KeychainSource{GOOS: "linux", Run: fakeRunner("tok", nil, &calls)}
	v, err := k.Get("BROKER")
	want := []call{{"secret-tool", []string{"lookup", "service", "efk", "name", "BROKER"}}}
	if err != nil || v != "tok" || !reflect.DeepEqual(calls, want) {
		t.Fatalf("%q %v %+v", v, err, calls)
	}
}

func TestKeychainFallsBackToDaemonEnv(t *testing.T) {
	var calls []call
	env := map[string]string{"X": "from-env"}
	k := KeychainSource{GOOS: "darwin", Run: fakeRunner("", errors.New("not found"), &calls),
		Getenv: func(n string) string { return env[n] }}
	if v, err := k.Get("X"); err != nil || v != "from-env" {
		t.Fatalf("%q %v", v, err)
	}
	if _, err := k.Get("MISSING"); code(err) != "SECRET_NOT_FOUND" {
		t.Fatalf("%v", err)
	}
	k.GOOS = "windows" // no keychain tool: env only, runner unused
	calls = nil
	if v, _ := k.Get("X"); v != "from-env" || len(calls) != 0 {
		t.Fatalf("%q %+v", v, calls)
	}
}

func TestKeychainRejectsBadName(t *testing.T) {
	k := KeychainSource{GOOS: "darwin", Run: func(context.Context, string, ...string) (string, error) {
		t.Fatal("runner called")
		return "", nil
	}}
	for _, n := range []string{"", "-w", "a b"} {
		if _, err := k.Get(n); code(err) != "SECRET_NOT_FOUND" {
			t.Fatalf("%q: %v", n, err)
		}
	}
}

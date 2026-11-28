//go:build !windows

package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeHermes puts a `hermes` script on a fresh PATH. It records its argv in <dir>/argv and runs body.
func fakeHermes(t *testing.T, body string) (env []string, dir string) {
	t.Helper()
	dir = t.TempDir()
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > '" + filepath.Join(dir, "argv") + "'\n" + body + "\n"
	if err := os.WriteFile(filepath.Join(dir, "hermes"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return []string{"PATH=" + dir + ":/usr/bin:/bin", "HOME=" + dir}, dir // the script needs cat and sleep
}

func runDirWithUsage(t *testing.T, usage string) string {
	t.Helper()
	rd := filepath.Join(t.TempDir(), "r1")
	if err := os.MkdirAll(rd, 0o700); err != nil {
		t.Fatal(err)
	}
	if usage != "" {
		_ = os.WriteFile(filepath.Join(rd, "usage.json"), []byte(usage), 0o600)
	}
	return rd
}

func TestCaptureHermesActivityWritesNamesOnly(t *testing.T) {
	fixture, err := os.ReadFile(filepath.Join("..", "usage", "testdata", "hermes-session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	fx := filepath.Join(t.TempDir(), "export.jsonl")
	_ = os.WriteFile(fx, fixture, 0o600)
	env, dir := fakeHermes(t, "echo 'warning: noise' >&2\ncat '"+fx+"'")
	rd := runDirWithUsage(t, `{"session_id":"s-1","input_tokens":1}`)
	var errw bytes.Buffer
	captureHermesActivity(nil, env, rd, &errw)
	argv, _ := os.ReadFile(filepath.Join(dir, "argv"))
	if got := strings.Fields(string(argv)); strings.Join(got, " ") != "sessions export --format jsonl --session-id s-1 -" {
		t.Fatalf("argv %q", got)
	}
	st, err := os.Stat(filepath.Join(rd, "activity.json"))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("activity.json: %v %v", st, err)
	}
	b, _ := os.ReadFile(filepath.Join(rd, "activity.json"))
	if !strings.Contains(string(b), `"terminal":2`) || !strings.Contains(string(b), `"skills":["ship-it","efk-plan","efk-repo-dev"]`) || strings.Contains(string(b), "SECRET-OUTPUT") || strings.Contains(string(b), "rm -rf") {
		t.Fatalf("activity.json = %s", b)
	}
	if errw.Len() != 0 {
		t.Fatalf("stderr: %s", errw.String())
	}
}

func TestCaptureHermesActivityFailuresLeaveNoFile(t *testing.T) {
	old := activityTimeout
	activityTimeout = 50 * time.Millisecond
	defer func() { activityTimeout = old }()
	cases := map[string]struct{ body, usage string }{
		"exit 1":        {"exit 1", `{"session_id":"s-1"}`},
		"no session id": {"echo '{\"messages\":[]}'", `{"input_tokens":1}`},
		"no usage.json": {"echo '{\"messages\":[]}'", ""},
		"bad id":        {"echo '{\"messages\":[]}'", `{"session_id":"s 1; rm"}`},
		"timeout":       {"sleep 5", `{"session_id":"s-1"}`},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			env, _ := fakeHermes(t, c.body)
			rd := runDirWithUsage(t, c.usage)
			var errw bytes.Buffer
			captureHermesActivity(nil, env, rd, &errw)
			if _, err := os.Stat(filepath.Join(rd, "activity.json")); err == nil {
				t.Fatal("activity.json written")
			}
			if n := strings.Count(errw.String(), "efk: activity not recorded for r1: "); n != 1 {
				t.Fatalf("want one log line, got %q", errw.String())
			}
		})
	}
}

func TestRefreshActivityDropsWorkerWrittenFile(t *testing.T) {
	env, dir := fakeHermes(t, "exit 0")
	for _, c := range []struct {
		harness string
		shadow  bool
	}{{"codex", false}, {"hermes", true}} {
		rd := runDirWithUsage(t, `{"session_id":"s-1"}`)
		_ = os.WriteFile(filepath.Join(rd, "activity.json"), []byte(`{"tools":{"forged":1},"source":"hermes-session"}`), 0o600)
		var errw bytes.Buffer
		refreshActivity(c.harness, c.shadow, nil, env, rd, &errw)
		if _, err := os.Stat(filepath.Join(rd, "activity.json")); err == nil {
			t.Fatalf("%+v: worker-written activity.json survived", c)
		}
		if _, err := os.Stat(filepath.Join(dir, "argv")); err == nil {
			t.Fatalf("%+v: hermes was run", c)
		}
	}
	rd := runDirWithUsage(t, `{"session_id":"s-1"}`)
	_ = os.WriteFile(filepath.Join(rd, "activity.json"), []byte(`{"tools":{"forged":1},"source":"hermes-session"}`), 0o600)
	var errw bytes.Buffer
	refreshActivity("hermes", false, nil, env, rd, &errw) // export prints nothing → parse error → no file
	if _, err := os.Stat(filepath.Join(rd, "activity.json")); err == nil {
		t.Fatal("stale activity.json survived a failed export")
	}
}

package diagnostics

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

const cfgYAML = "name: t\nroles:\n  builder:\n    harness: hermes\n    model: p/m\n    env_allow: [PATH, HOME]\n"

var human = eventlog.Actor{Kind: "human", ID: "u"}

// fixture builds a healthy factory: config, a 2-event log with a matching snapshot.
func fixture(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), ".factory")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "efk.yaml"), []byte(cfgYAML), 0o644); err != nil {
		t.Fatal(err)
	}
	s := store.Open(dir, store.Options{})
	ctx := context.Background()
	for _, id := range []string{"t1", "t2"} {
		id := id
		if err := s.Mutate(ctx, store.Meta{Actor: human}, func(tx *store.Tx) error {
			_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: id, PlanID: "p"})
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	return dir
}

func opts(dir string) Options {
	return Options{
		Dir: dir, Version: "1.0.0",
		Environ:  func() []string { return []string{"PATH=/bin"} },
		LookPath: func(s string) (string, error) { return "/bin/" + s, nil },
		Run:      func(context.Context, string, ...string) error { return nil },
		FreeMB:   func(string) int64 { return 5000 },
	}
}

func get(t *testing.T, r Report, id string) Check {
	t.Helper()
	for _, c := range r.Checks {
		if c.ID == id {
			return c
		}
	}
	t.Fatalf("no check %s", id)
	return Check{}
}

func TestHealthyFactory(t *testing.T) {
	dir := fixture(t)
	o := opts(dir)
	_ = os.MkdirAll(filepath.Join(dir, "locks"), 0o755)
	l, err := lock.Acquire(context.Background(), filepath.Join(dir, "locks", "daemon.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Release()
	_ = os.WriteFile(filepath.Join(dir, "locks", DaemonVersionFile), []byte("1.0.0\n"), 0o644)
	r := Run(context.Background(), o)
	for _, c := range r.Checks {
		if c.Status != OK || c.Fix != "" {
			t.Errorf("%+v", c)
		}
	}
	if r.Status != OK || len(r.Checks) != 10 {
		t.Fatalf("%+v", r)
	}
}

func TestDaemonChecks(t *testing.T) {
	dir := fixture(t)
	if c := get(t, Run(context.Background(), opts(dir)), "daemon"); c.Status != Warn || !strings.Contains(c.Fix, "efk daemon") {
		t.Fatalf("%+v", c)
	}
	_ = os.MkdirAll(filepath.Join(dir, "locks"), 0o755)
	l, err := lock.Acquire(context.Background(), filepath.Join(dir, "locks", "daemon.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Release()
	_ = os.WriteFile(filepath.Join(dir, "locks", DaemonVersionFile), []byte("0.9.0\n"), 0o644)
	if c := get(t, Run(context.Background(), opts(dir)), "daemon"); c.Status != Fail || !strings.Contains(c.Detail, "0.9.0") {
		t.Fatalf("%+v", c)
	}
}

func TestKillswitchWarns(t *testing.T) {
	dir := fixture(t)
	s := store.Open(dir, store.Options{})
	if err := s.Mutate(context.Background(), store.Meta{Actor: human}, func(tx *store.Tx) error {
		_, err := tx.Emit("killswitch_engaged", eventlog.KillswitchData{Reason: "x"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(context.Background())
	if c := get(t, Run(context.Background(), opts(dir)), "killswitch"); c.Status != Warn || !strings.Contains(c.Fix, "efk killswitch off") {
		t.Fatalf("%+v", c)
	}
}

func claim(t *testing.T, dir string, at time.Time) {
	t.Helper()
	s := store.Open(dir, store.Options{})
	if err := s.Mutate(context.Background(), store.Meta{Actor: human, Now: func() time.Time { return at }}, func(tx *store.Tx) error {
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(context.Background())
}

func TestClaims(t *testing.T) {
	dir := fixture(t)
	claim(t, dir, time.Now().Add(-2*time.Hour))
	c := get(t, Run(context.Background(), opts(dir)), "claims")
	if c.Status != Fail || !strings.Contains(c.Detail, "t1 (expired)") || c.Fix != "efk sweep" {
		t.Fatalf("%+v", c)
	}

	dir = fixture(t)
	claim(t, dir, time.Now())
	if c := get(t, Run(context.Background(), opts(dir)), "claims"); c.Status != OK {
		t.Fatalf("fresh claim: %+v", c)
	}
	// dead pgid: pgid 2^22-ish with a recorded start that cannot match
	_ = os.MkdirAll(filepath.Join(dir, "runs", "r1"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "runs", "r1", "pgid"), []byte("4194000\nnever\n"), 0o644)
	if c := get(t, Run(context.Background(), opts(dir)), "claims"); c.Status != Fail || !strings.Contains(c.Detail, "orphaned") {
		t.Fatalf("orphan: %+v", c)
	}
}

func TestChainTampered(t *testing.T) {
	dir := fixture(t)
	p := filepath.Join(dir, "events.jsonl")
	b, _ := os.ReadFile(p)
	_ = os.WriteFile(p, []byte(strings.Replace(string(b), `"id":"u"`, `"id":"v"`, 1)), 0o644)
	r := Run(context.Background(), opts(dir))
	if c := get(t, r, "event_log"); c.Status != Fail || !strings.Contains(c.Fix, "efk verify-log") {
		t.Fatalf("%+v", c)
	}
	if r.Status != Fail {
		t.Fatal(r.Status)
	}
}

func TestBoardSnapshotMismatch(t *testing.T) {
	dir := fixture(t)
	p := filepath.Join(dir, "snapshot.json")
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"t1"`) {
		t.Fatalf("snapshot lacks t1: %s", b)
	}
	_ = os.WriteFile(p, []byte(strings.Replace(string(b), `"t1"`, `"tX"`, 1)), 0o644)
	if c := get(t, Run(context.Background(), opts(dir)), "board"); c.Status != Fail || !strings.Contains(c.Detail, "differs") {
		t.Fatalf("%+v", c)
	}
}

func TestHarnesses(t *testing.T) {
	dir := fixture(t)
	o := opts(dir)
	o.LookPath = func(string) (string, error) { return "", errors.New("nope") }
	c := get(t, Run(context.Background(), o), "harnesses")
	if c.Status != Fail || !strings.Contains(c.Detail, "hermes not on PATH") || !strings.Contains(c.Fix, "command -v hermes") {
		t.Fatalf("%+v", c)
	}
	o = opts(dir)
	o.Run = func(_ context.Context, n string, a ...string) error {
		if len(a) == 1 && a[0] == "--version" {
			return errors.New("boom")
		}
		return nil
	}
	if c := get(t, Run(context.Background(), o), "harnesses"); c.Status != Fail || !strings.Contains(c.Detail, "--version failed") {
		t.Fatalf("%+v", c)
	}
}

func TestGHAuth(t *testing.T) {
	o := opts(fixture(t))
	o.Run = func(_ context.Context, n string, a ...string) error {
		if n == "gh" {
			return errors.New("not logged in")
		}
		return nil
	}
	if c := get(t, Run(context.Background(), o), "gh_auth"); c.Status != Fail || c.Fix != "gh auth login" {
		t.Fatalf("%+v", c)
	}
}

func TestConfigBroken(t *testing.T) {
	dir := fixture(t)
	_ = os.WriteFile(filepath.Join(dir, "efk.yaml"), []byte("bogus_key: 1\n"), 0o644)
	r := Run(context.Background(), opts(dir))
	if c := get(t, r, "config"); c.Status != Fail || c.Fix != "efk config check" {
		t.Fatalf("%+v", c)
	}
	_ = os.Remove(filepath.Join(dir, "efk.yaml"))
	if c := get(t, Run(context.Background(), opts(dir)), "config"); c.Status != Fail || c.Fix != "efk init" {
		t.Fatalf("%+v", c)
	}
}

func TestDiskLow(t *testing.T) {
	o := opts(fixture(t))
	o.FreeMB = func(string) int64 { return 100 }
	if c := get(t, Run(context.Background(), o), "disk"); c.Status != Fail {
		t.Fatalf("%+v", c)
	}
}

func TestHermesEnvWarnsNamesOnly(t *testing.T) {
	o := opts(fixture(t))
	o.Environ = func() []string {
		return []string{"HERMES_HOME=/SENTINEL-VALUE", "HERMES_X=SENTINEL-VALUE2", "PATH=/bin"}
	}
	r := Run(context.Background(), o)
	c := get(t, r, "hermes_env")
	if c.Status != Warn || !strings.Contains(c.Detail, "HERMES_HOME") || !strings.Contains(c.Fix, "env -u HERMES_HOME") {
		t.Fatalf("%+v", c)
	}
	if r.Status == Fail {
		t.Fatal("warn must not fail the report")
	}
}

// AC-2: no write under the factory dir.
func TestReadOnly(t *testing.T) {
	dir := fixture(t)
	snap := func() map[string]time.Time {
		m := map[string]time.Time{}
		_ = filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
			if err == nil {
				m[p] = fi.ModTime()
			}
			return nil
		})
		return m
	}
	before := snap()
	time.Sleep(10 * time.Millisecond)
	Run(context.Background(), opts(dir))
	after := snap()
	if len(before) != len(after) {
		t.Fatalf("files changed: %v -> %v", before, after)
	}
	for p, m := range before {
		if !after[p].Equal(m) {
			t.Errorf("%s mtime changed", p)
		}
	}
}

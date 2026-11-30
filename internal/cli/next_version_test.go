package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// fakeVersioned puts a fake `name` first on PATH: `--version` prints stdout version lines (and a
// stderr warning), any other argv exits 0.
func fakeVersioned(t *testing.T, name, stdout string) string {
	t.Helper()
	bin := t.TempDir()
	script := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'WARNING: stale gateway' >&2; printf '%s' '" + stdout + "'; exit 0; fi\necho worker ran\n"
	if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return bin
}

func versionSetup(t *testing.T) {
	t.Helper()
	workSetup(t, "")
	Register("next", Next(effect.NewRegistry()))
	writeCfg(t, "roles:\n  engineer: {harness: pi, model: m/x, env_allow: [PATH, HOME]}\n")
	withTTY(t, true)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

func claimedEvents(t *testing.T) []eventlog.RunData {
	t.Helper()
	var out []eventlog.RunData
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(context.Background()) }()
	_ = s.Tail(context.Background(), 0, func(ev eventlog.Event) error {
		if ev.Type == "claimed" {
			var d eventlog.RunData
			_ = json.Unmarshal(ev.Data, &d)
			out = append(out, d)
		}
		return nil
	})
	return out
}

func TestNextRecordsHarnessVersionOnClaimed(t *testing.T) {
	versionSetup(t)
	fakeVersioned(t, "pi", "pi 1.5.2\nsecond line\n")
	queue(t, "t1")
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	cl := claimedEvents(t)
	if len(cl) != 1 || cl[0].HarnessVersion != "pi 1.5.2" || cl[0].Harness != "pi" {
		t.Fatalf("claimed = %+v", cl)
	}
	b, _ := store.Open(".factory", store.Options{}).Board(context.Background())
	if b.HarnessVersions["pi"] != "pi 1.5.2" {
		t.Fatalf("board versions = %v", b.HarnessVersions)
	}
}

// The probe runs before s.Mutate: from inside the probe another writer must get the board lock.
func TestNextProbesVersionBeforeMutate(t *testing.T) {
	versionSetup(t)
	fakeVersioned(t, "pi", "pi 9\n")
	queue(t, "t1")
	old := harnessVersionProbe
	t.Cleanup(func() { harnessVersionProbe = old })
	var probed, wrote bool
	var path string
	harnessVersionProbe = func(ctx context.Context, id, p string) string {
		probed, path = true, p
		cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		s := store.Open(".factory", store.Options{})
		defer func() { _ = s.Close(cctx) }()
		wrote = s.Mutate(cctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
			_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "from-probe", Role: "other"})
			return err
		}) == nil
		return old(ctx, id, p)
	}
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if !probed || !wrote {
		t.Fatalf("probed=%v wrote-during-probe=%v: the board lock was held during the probe", probed, wrote)
	}
	if path == "" || path != os.Getenv("PATH") {
		t.Fatalf("probe PATH = %q, want the worker PATH", path)
	}
	if cl := claimedEvents(t); len(cl) != 1 || cl[0].HarnessVersion != "pi 9" {
		t.Fatalf("claimed = %+v", cl)
	}
}

// An idle poll (nothing queued) execs nothing; a failed probe still claims, with no version.
func TestNextVersionProbeSkippedWhenIdleAndNeverFailsClaim(t *testing.T) {
	versionSetup(t)
	old := harnessVersionProbe
	t.Cleanup(func() { harnessVersionProbe = old })
	n := 0
	harnessVersionProbe = func(ctx context.Context, id, p string) string { n++; return old(ctx, id, p) }
	fakeVersioned(t, "pi", "pi 1\n")
	if c, out, _ := run(t, nil, "next", "--role", "engineer"); c != 0 || n != 0 {
		t.Fatalf("idle: %d %s probes=%d", c, out, n)
	}
	bin := fakeVersioned(t, "pi", "")
	_ = os.WriteFile(filepath.Join(bin, "pi"), []byte("#!/bin/sh\nexit 3\n"), 0o755)
	queue(t, "t1")
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if cl := claimedEvents(t); len(cl) != 1 || cl[0].HarnessVersion != "" || n != 1 {
		t.Fatalf("claimed = %+v probes=%d", cl, n)
	}
}

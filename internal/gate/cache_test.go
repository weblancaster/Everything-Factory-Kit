package gate

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func cached(t *testing.T, cmd string, c *Cache, env []string) Result {
	t.Helper()
	d := t.TempDir()
	r, err := Run(context.Background(), Spec{Commands: map[string]string{"t": cmd}, Dir: d, Env: env, Slots: 1,
		LockDir: filepath.Join(d, "locks"), Cache: c})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func counter(t *testing.T) (string, func() int) {
	f := filepath.Join(t.TempDir(), "n")
	return "echo x >> " + f, func() int {
		b, _ := os.ReadFile(f)
		return len(b) / 2
	}
}

func mk(t *testing.T) *Cache {
	return &Cache{Dir: filepath.Join(t.TempDir(), "c"), Tree: "T", Fingerprint: "go1", RunID: "r-1"}
}

func TestCacheHitSkipsCommand(t *testing.T) {
	cmd, n := counter(t)
	c := mk(t)
	e := env()
	if r := cached(t, cmd, c, e); !r.OK() || len(r.Cached) != 0 {
		t.Fatalf("%+v", r)
	}
	r := cached(t, cmd, c, e)
	if !r.OK() || r.Cached["t"] != "r-1" || n() != 1 {
		t.Fatalf("%+v runs=%d", r, n())
	}
}

func TestCacheKeyInputsEachInvalidate(t *testing.T) {
	for _, tc := range []struct {
		name string
		mut  func(c *Cache, cmd *string, env *[]string)
	}{
		{"tree", func(c *Cache, _ *string, _ *[]string) { c.Tree = "T2" }},
		{"fingerprint", func(c *Cache, _ *string, _ *[]string) { c.Fingerprint = "go2" }},
		{"command", func(_ *Cache, cmd *string, _ *[]string) { *cmd += " ; true" }},
		{"env", func(_ *Cache, _ *string, e *[]string) { *e = append(*e, "X=1") }},
		{"gate name", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd, n := counter(t)
			c := mk(t)
			e := env()
			cached(t, cmd, c, e)
			if tc.mut != nil {
				tc.mut(c, &cmd, &e)
			} else {
				d := t.TempDir()
				_, _ = Run(context.Background(), Spec{Commands: map[string]string{"other": cmd}, Dir: d, Env: e, Slots: 1, LockDir: filepath.Join(d, "l"), Cache: c})
				if n() != 2 {
					t.Fatalf("runs=%d", n())
				}
				return
			}
			r := cached(t, cmd, c, e)
			if len(r.Cached) != 0 {
				t.Fatalf("hit despite changed %s", tc.name)
			}
		})
	}
}

func TestFailureNeverStored(t *testing.T) {
	c := mk(t)
	if r := cached(t, "exit 1", c, env()); r.OK() {
		t.Fatal("should fail")
	}
	if es, _ := os.ReadDir(c.Dir); len(es) != 0 {
		t.Fatalf("stored %d entries", len(es))
	}
}

func TestCacheOffOrNoFingerprint(t *testing.T) {
	cmd, n := counter(t)
	for _, c := range []*Cache{nil, {Dir: filepath.Join(t.TempDir(), "c"), Tree: "T"}} {
		cached(t, cmd, c, env())
		cached(t, cmd, c, env())
	}
	if n() != 4 {
		t.Fatalf("runs=%d", n())
	}
}

func TestExpiryAndClear(t *testing.T) {
	cmd, n := counter(t)
	now := time.Unix(1_000_000, 0)
	c := mk(t)
	c.Now = func() time.Time { return now }
	cached(t, cmd, c, env())
	now = now.Add(CacheTTL - time.Minute)
	if r := cached(t, cmd, c, env()); len(r.Cached) != 1 {
		t.Fatal("expected hit before expiry")
	}
	now = now.Add(2 * time.Minute)
	if r := cached(t, cmd, c, env()); len(r.Cached) != 0 || n() != 2 {
		t.Fatalf("expected rerun after expiry, runs=%d", n())
	}
	k, err := ClearCache(c.Dir)
	if err != nil || k != 1 {
		t.Fatalf("%d %v", k, err)
	}
	if r := cached(t, cmd, c, env()); len(r.Cached) != 0 || n() != 3 {
		t.Fatal("expected rerun after clear")
	}
}

// W1 puts the task identity in Spec.Env, so the cache key covers it: another EFK_TASK_ID
// misses the cache and runs the command; the same identity on the same tree hits.
func TestCacheKeyCoversIdentity(t *testing.T) {
	out := filepath.Join(t.TempDir(), "ids")
	c := mk(t)
	d := t.TempDir()
	runAs := func(id string) Result {
		r, err := Run(context.Background(), Spec{Commands: map[string]string{"t": `echo "$EFK_TASK_ID" >> ` + out}, Dir: d,
			Env: append(env(), "EFK_TASK_ID="+id), Slots: 1, LockDir: filepath.Join(d, "locks"), Cache: c})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	if r := runAs("t1"); !r.OK() || len(r.Cached) != 0 {
		t.Fatalf("t1: %+v", r)
	}
	if r := runAs("t2"); !r.OK() || len(r.Cached) != 0 {
		t.Fatalf("t2 was answered from t1's cache: %+v", r)
	}
	if r := runAs("t1"); !r.OK() || r.Cached["t"] != "r-1" {
		t.Fatalf("t1 again missed its own cache: %+v", r)
	}
	if b, _ := os.ReadFile(out); string(b) != "t1\nt2\n" {
		t.Fatalf("command saw %q, want %q", b, "t1\nt2\n")
	}
}

func TestCacheKeyHydrationDigest(t *testing.T) {
	c := mk(t)
	base := c.Key("t", "cmd", []string{"A=1"})
	// Empty digest: the key is what it was before the field existed.
	c.HydrationDigest = ""
	if c.Key("t", "cmd", []string{"A=1"}) != base {
		t.Fatal("empty digest changed the key")
	}
	c.HydrationDigest = "d1"
	k1 := c.Key("t", "cmd", []string{"A=1"})
	c.HydrationDigest = "d2"
	k2 := c.Key("t", "cmd", []string{"A=1"})
	if k1 == base || k1 == k2 {
		t.Fatalf("digest does not invalidate: %s %s %s", base, k1, k2)
	}
}

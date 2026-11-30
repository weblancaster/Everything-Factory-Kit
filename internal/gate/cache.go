package gate

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// CacheTTL is how long a cached pass stays valid.
const CacheTTL = 7 * 24 * time.Hour

// Cache enables the content-addressed pass cache for a Run. It is off unless Dir, Tree and
// Fingerprint are all set: without a toolchain fingerprint nothing is guessed.
type Cache struct {
	Dir         string // e.g. .factory/cache/gates
	Tree        string // git tree id of the committed HEAD
	Fingerprint string // output of gates.fingerprint
	RunID       string // recorded as the source of entries stored by this run
	// HydrationDigest fingerprints the copied-in ignored files of the directory being tested (see
	// cli.hydrationDigest). Part of the key only when non-empty, so a factory without hydration
	// keeps its existing entries.
	HydrationDigest string
	Now             func() time.Time // nil = time.Now
}

func (c *Cache) on() bool { return c != nil && c.Dir != "" && c.Tree != "" && c.Fingerprint != "" }

func (c *Cache) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

type entry struct {
	RunID    string    `json:"run_id"`
	StoredAt time.Time `json:"stored_at"`
}

// Key hashes every input a gate result depends on.
func (c *Cache) Key(name, command string, env []string) string {
	e := slices.Clone(env)
	slices.Sort(e)
	parts := []any{c.Tree, name, command, e, c.Fingerprint}
	if c.HydrationDigest != "" {
		parts = append(parts, c.HydrationDigest)
	}
	b, _ := json.Marshal(parts)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// Lookup returns the source run id of a fresh cached pass.
func (c *Cache) Lookup(key string) (string, bool) {
	b, err := os.ReadFile(filepath.Join(c.Dir, key+".json"))
	if err != nil {
		return "", false
	}
	var e entry
	if json.Unmarshal(b, &e) != nil || c.now().Sub(e.StoredAt) >= CacheTTL {
		return "", false
	}
	return e.RunID, true
}

// Store records a passing result. Failures must never be passed here.
func (c *Cache) Store(key string) error {
	if err := os.MkdirAll(c.Dir, 0o755); err != nil {
		return err
	}
	b, _ := json.Marshal(entry{RunID: c.RunID, StoredAt: c.now()})
	tmp, err := os.CreateTemp(c.Dir, ".tmp-*")
	if err != nil {
		return err
	}
	_, werr := tmp.Write(b)
	if cerr := tmp.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		_ = os.Remove(tmp.Name())
		return werr
	}
	return os.Rename(tmp.Name(), filepath.Join(c.Dir, key+".json"))
}

// ClearCache empties the cache directory and returns how many entries were removed.
func ClearCache(dir string) (int, error) {
	es, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	n := 0
	for _, e := range es {
		if err := os.Remove(filepath.Join(dir, e.Name())); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

package config

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// SafetyOnly returns a config holding only c's safety leaves (classed against c's own roles).
func SafetyOnly(c *Config) *Config {
	m, cls := map[string]any{}, checkers(c)
	walk(tree(c), nil, func(p []string, v any) {
		if Class(strings.Join(p, "."), cls) == Safety {
			set(m, p, v)
		}
	})
	out, _ := fromTree(m)
	return out
}

// SafetyBlob is the canonical JSON of c's safety leaves: what `efk apply` stores and hashes.
// encoding/json sorts map keys, so equal configs give equal bytes.
func SafetyBlob(c *Config) []byte {
	b, _ := json.Marshal(SafetyOnly(c))
	return b
}

// Applied loads the last applied safety baseline. nil config + "" sha means never applied.
func Applied(ctx context.Context, s store.Store, blobs eventlog.Blobs) (*Config, string, error) {
	b, err := s.Board(ctx)
	if err != nil {
		return nil, "", err
	}
	c, err := AppliedAt(b.ConfigSHA256, blobs)
	return c, b.ConfigSHA256, err
}

// AppliedAt loads the baseline blob sha (from a board already in hand, e.g. inside Mutate).
func AppliedAt(sha string, blobs eventlog.Blobs) (*Config, error) {
	if sha == "" {
		return nil, nil
	}
	body, err := blobs.Get(sha)
	if err != nil {
		if errors.Is(err, eventlog.ErrTampered) {
			return nil, efkerr.New("CONFIG_BASELINE_TAMPERED", err.Error())
		}
		return nil, efkerr.New("CONFIG_BASELINE_TAMPERED", fmt.Sprintf("applied config blob %s: %v", sha, err))
	}
	var c Config
	if err := json.Unmarshal(body, &c); err != nil {
		return nil, efkerr.New("CONFIG_BASELINE_TAMPERED", err.Error())
	}
	return &c, nil
}

// Change is one safety leaf that differs between the file and the applied baseline.
type Change struct {
	Path string `json:"path"`
	From any    `json:"from"`
	To   any    `json:"to"`
}

// Diff lists safety changes the file makes against applied (nil = never applied), sorted by path.
func Diff(file, applied *Config) []Change {
	a, f := Flatten(SafetyOnly(applied)), Flatten(SafetyOnly(file))
	keys := map[string]bool{}
	for k := range a {
		keys[k] = true
	}
	for k := range f {
		keys[k] = true
	}
	var out []Change
	for k := range keys {
		if !reflect.DeepEqual(a[k], f[k]) {
			out = append(out, Change{Path: k, From: a[k], To: f[k]})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

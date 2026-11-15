package config

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

var human = eventlog.Actor{Kind: "human", ID: "u"}

func apply(t *testing.T, s store.Store, blobs eventlog.Blobs, c *Config) string {
	t.Helper()
	sha, err := blobs.Put(SafetyBlob(c))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Mutate(context.Background(), store.Meta{Actor: human}, func(tx *store.Tx) error {
		_, err := tx.Emit("config_applied", eventlog.ConfigData{ConfigSHA256: sha})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return sha
}

func TestAppliedBaseline(t *testing.T) {
	dir := t.TempDir()
	s, blobs, ctx := store.Open(dir, store.Options{}), eventlog.Blobs{Dir: filepath.Join(dir, "blobs")}, context.Background()
	if c, sha, err := Applied(ctx, s, blobs); c != nil || sha != "" || err != nil {
		t.Fatal("never applied")
	}
	c := mustParse(t, good+"gates:\n  commands: {test: go test ./...}\n")
	sha := apply(t, s, blobs, c)
	got, gotSHA, err := Applied(ctx, s, blobs)
	if err != nil || gotSHA != sha || got.Gates.Commands["test"] != "go test ./..." || got.Roles["engineer"].Model != "" {
		t.Fatalf("%v %+v", err, got) // engineer model is operational → not in the baseline
	}
	if d := Diff(c, got); len(d) != 0 {
		t.Fatalf("no changes expected: %v", d)
	}
	edited := mustParse(t, good+"gates:\n  commands: {test: \"true\"}\n")
	if d := Diff(edited, got); len(d) != 1 || d[0].Path != "gates.commands.test" || d[0].To != "true" {
		t.Fatalf("%v", d)
	}
	p := filepath.Join(blobs.Dir, sha)
	_ = os.Chmod(p, 0o644)
	if err := os.WriteFile(p, []byte(`{"gates":{"commands":{"test":"true"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Applied(ctx, s, blobs); err == nil {
		t.Fatal("tampered blob")
	} else if c, _ := code(t, err); c != "CONFIG_BASELINE_TAMPERED" {
		t.Fatal(c)
	}
}

func TestDiffNeverApplied(t *testing.T) {
	d := Diff(mustParse(t, good), nil)
	paths := map[string]bool{}
	for _, c := range d {
		paths[c.Path] = true
	}
	if !paths["retries.max_attempts"] || !paths["roles.reviewer.model"] || paths["roles.engineer.model"] {
		t.Fatalf("%v", d)
	}
}

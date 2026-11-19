package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func rescueFixture(t *testing.T, run string) (ws, fd, dir string) {
	t.Helper()
	ws, fd = t.TempDir(), t.TempDir()
	dir = filepath.Join(ws, ".factory", "artifacts", run)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return ws, fd, dir
}

func TestRescueWorkspaceReviewSafety(t *testing.T) {
	secret := filepath.Join(t.TempDir(), "secret")
	_ = os.WriteFile(secret, []byte("TOPSECRET"), 0o600)

	t.Run("copies regular file 0600", func(t *testing.T) {
		ws, fd, d := rescueFixture(t, "r1")
		_ = os.WriteFile(filepath.Join(d, "review.json"), []byte("{}"), 0o644)
		rescueWorkspaceReview(ws, fd, "r1")
		fi, err := os.Stat(filepath.Join(fd, "artifacts", "r1", "review.json"))
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("%v %v", fi, err)
		}
	})
	t.Run("symlinked file not followed", func(t *testing.T) {
		ws, fd, d := rescueFixture(t, "r1")
		_ = os.Symlink(secret, filepath.Join(d, "review.json"))
		rescueWorkspaceReview(ws, fd, "r1")
		if _, err := os.Stat(filepath.Join(fd, "artifacts", "r1", "review.json")); err == nil {
			t.Fatal("symlink target copied")
		}
	})
	t.Run("symlinked parent dir not followed", func(t *testing.T) {
		ws, fd := t.TempDir(), t.TempDir()
		out := t.TempDir()
		_ = os.MkdirAll(filepath.Join(out, "artifacts", "r1"), 0o755)
		_ = os.WriteFile(filepath.Join(out, "artifacts", "r1", "review.json"), []byte("{}"), 0o600)
		_ = os.Symlink(out, filepath.Join(ws, ".factory"))
		rescueWorkspaceReview(ws, fd, "r1")
		if _, err := os.Stat(filepath.Join(fd, "artifacts", "r1", "review.json")); err == nil {
			t.Fatal("symlinked dir followed")
		}
	})
	t.Run("oversize rejected", func(t *testing.T) {
		ws, fd, d := rescueFixture(t, "r1")
		_ = os.WriteFile(filepath.Join(d, "review.json"), []byte(strings.Repeat("x", maxRescuedReview+1)), 0o600)
		rescueWorkspaceReview(ws, fd, "r1")
		if _, err := os.Stat(filepath.Join(fd, "artifacts", "r1", "review.json")); err == nil {
			t.Fatal("oversize copied")
		}
	})
	t.Run("canonical review wins", func(t *testing.T) {
		ws, fd, d := rescueFixture(t, "r1")
		_ = os.WriteFile(filepath.Join(d, "review.json"), []byte("ws"), 0o600)
		dst := filepath.Join(fd, "artifacts", "r1", "review.json")
		_ = os.MkdirAll(filepath.Dir(dst), 0o700)
		_ = os.WriteFile(dst, []byte("canon"), 0o600)
		rescueWorkspaceReview(ws, fd, "r1")
		if b, _ := os.ReadFile(dst); string(b) != "canon" {
			t.Fatalf("overwrote: %q", b)
		}
	})
	t.Run("traversal run id refused", func(t *testing.T) {
		ws, fd, _ := rescueFixture(t, "r1")
		for _, id := range []string{"../x", "..", "a/b", "."} {
			rescueWorkspaceReview(ws, fd, id)
		}
		if ents, _ := os.ReadDir(fd); len(ents) != 0 {
			t.Fatalf("wrote %v", ents)
		}
	})
	t.Run("other run not picked up", func(t *testing.T) {
		ws, fd, d := rescueFixture(t, "old")
		_ = os.WriteFile(filepath.Join(d, "review.json"), []byte("{}"), 0o600)
		rescueWorkspaceReview(ws, fd, "new")
		if _, err := os.Stat(filepath.Join(fd, "artifacts", "new", "review.json")); err == nil {
			t.Fatal("stale review rescued")
		}
	})
}

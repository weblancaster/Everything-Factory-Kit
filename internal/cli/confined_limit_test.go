package cli

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A regular file over the limit is refused with errNotConfined before it is opened, so one that
// is also unreadable still gives that error (as it did before openConfined was shared with
// tailConfined), not the open error; a file within the limit keeps the open error, and head
// mode never refuses for size.
func TestReadConfinedOversizedUnreadable(t *testing.T) {
	base := t.TempDir()
	p := filepath.Join(base, "f")
	if err := os.WriteFile(p, []byte("0123456789"), 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(p, 0o600) })
	if f, err := os.Open(p); err == nil {
		_ = f.Close()
		t.Skip("a mode 000 file is readable here (root, or no permission bits)")
	}
	if _, err := readConfined(base, "f", 4); !errors.Is(err, errNotConfined) {
		t.Fatalf("oversized: %v, want errNotConfined", err)
	}
	if _, err := readConfined(base, "f", 10); err == nil || errors.Is(err, errNotConfined) {
		t.Fatalf("at the limit: %v, want the open error", err)
	}
	if _, err := readConfinedN(base, "f", 4, true); err == nil || errors.Is(err, errNotConfined) {
		t.Fatalf("head mode: %v, want the open error", err)
	}
	if _, _, err := tailConfined(base, "f", 4); err == nil || errors.Is(err, errNotConfined) {
		t.Fatalf("tail: %v, want the open error", err)
	}
}

//go:build unix

package cli

import (
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// A FIFO inside a copied directory fails the whole hydration closed; it is never opened (an open
// with no writer would block the daemon forever).
func TestHydrationFIFOFailsClosed(t *testing.T) {
	hydrateSetup(t, "worktree:\n  copy_ignored: [cache]\n", map[string]string{"cache/a": "a"})
	if err := unix.Mkfifo("cache/pipe", 0o600); err != nil {
		t.Fatal(err)
	}
	hydrateDaemonOnce(t)
	tk := hydrateBlockedWith(t, "WORKTREE_HYDRATION_FAILED")
	if !strings.Contains(tk.LastMessage, "cache/pipe") {
		t.Fatal(tk.LastMessage)
	}
}

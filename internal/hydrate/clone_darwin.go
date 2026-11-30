//go:build darwin

package hydrate

import (
	"io/fs"

	"golang.org/x/sys/unix"
)

// platformClone copies src to a new dst with APFS clonefile (copy-on-write, never following a
// link); other filesystems fail it.
func platformClone(src, dst string, _ fs.FileMode) error {
	return unix.Clonefile(src, dst, unix.CLONE_NOFOLLOW)
}

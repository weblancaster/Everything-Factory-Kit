//go:build linux

package hydrate

import (
	"io/fs"
	"os"

	"golang.org/x/sys/unix"
)

// platformClone reflinks src to a new dst with FICLONE; filesystems without reflinks fail it.
func platformClone(src, dst string, mode fs.FileMode) error {
	in, err := openRead(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode|0o600)
	if err != nil {
		return err
	}
	if err := unix.IoctlFileClone(int(out.Fd()), int(in.Fd())); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return os.Chmod(dst, mode)
}

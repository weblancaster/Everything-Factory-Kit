//go:build linux || darwin

package procstat

import (
	"io/fs"
	"syscall"
)

// inodeSupported: this platform exposes (device, inode), so hard links are counted once.
const inodeSupported = true

// fileKey is the (device, inode) identity of a file; ok=false when the platform data is missing.
func fileKey(fi fs.FileInfo) (key [2]uint64, ok bool) {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return key, false
	}
	return [2]uint64{uint64(st.Dev), uint64(st.Ino)}, true //nolint:unconvert // Dev is int32 on darwin
}

// linkCount is the number of names the file has (1 when unknown).
func linkCount(fi fs.FileInfo) uint64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return uint64(st.Nlink) //nolint:unconvert // Nlink is uint16 on darwin
	}
	return 1
}

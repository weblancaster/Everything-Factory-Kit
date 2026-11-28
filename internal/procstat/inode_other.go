//go:build !linux && !darwin

package procstat

import "io/fs"

// inodeSupported: no (device, inode) identity here; every name counts (no sampler runs here anyway).
const inodeSupported = false

func fileKey(fs.FileInfo) (key [2]uint64, ok bool) { return key, false }

func linkCount(fs.FileInfo) uint64 { return 1 }

//go:build linux || solaris || aix

package approve

import "golang.org/x/sys/unix"

const ioctlGetTermios = unix.TCGETS

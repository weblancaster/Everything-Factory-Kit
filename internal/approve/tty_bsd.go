//go:build darwin || freebsd || netbsd || openbsd || dragonfly

package approve

import "golang.org/x/sys/unix"

const ioctlGetTermios = unix.TIOCGETA

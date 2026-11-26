//go:build linux || darwin

package procstat

import (
	"syscall"
	"time"
)

// getrusage is user+system time of who (RUSAGE_SELF or RUSAGE_CHILDREN).
func getrusage(who int) (time.Duration, error) {
	var ru syscall.Rusage
	if err := syscall.Getrusage(who, &ru); err != nil {
		return 0, err
	}
	tv := func(t syscall.Timeval) time.Duration { return time.Duration(t.Nano()) }
	return tv(ru.Utime) + tv(ru.Stime), nil
}

func rusage() (self, children time.Duration, err error) {
	if self, err = getrusage(syscall.RUSAGE_SELF); err != nil {
		return 0, 0, err
	}
	children, err = getrusage(syscall.RUSAGE_CHILDREN)
	return self, children, err
}

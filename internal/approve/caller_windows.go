//go:build windows

package approve

import "os"

func currentCaller() Caller { return Caller{PPID: os.Getppid(), Parent: "unknown"} }

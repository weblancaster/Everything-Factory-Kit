//go:build !linux && !darwin

package procstat

// Supported reports whether this platform has a Source: not here (the daemon service is
// launchd/systemd only), so no file is written and overview omits daemon.resources.
const Supported = false

// NewSource returns nil on unsupported platforms.
func NewSource(string) Source { return nil }

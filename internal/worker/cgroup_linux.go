//go:build linux

package worker

// platformScopes: Linux confines a run to its own systemd user scope (cgroup v2 MemoryMax=).
const platformScopes = true

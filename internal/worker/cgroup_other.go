//go:build !linux

package worker

// platformScopes: no cgroups here; Spec.MemoryMax is a soft RSS cap (see softcap in cgroup.go).
const platformScopes = false

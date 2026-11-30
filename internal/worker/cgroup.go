package worker

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/procstat"
)

// Per-run memory confinement. On Linux Spec.MemoryMax puts the run in its own cgroup v2 scope:
//
//	systemd-run --user --scope --quiet --slice=S --unit=U -p MemoryMax=N -- [Prefix...] argv...
//
// systemd-run sits OUTSIDE Spec.Prefix: bwrap masks /run/user/<uid>/bus, so it must start first.
// The scope is not --collect'ed: a failed (oom-kill) scope stays queryable until reset-failed.
// Elsewhere MemoryMax is a soft RSS cap sampled every softCapEvery.
//
// The vars below are test seams.
var (
	scopesOn      = platformScopes
	systemdRunBin = "systemd-run"
	systemctlBin  = "systemctl"
	procRoot      = "/proc"
	cgroupRoot    = "/sys/fs/cgroup"

	cgroupPollEvery = 10 * time.Millisecond
	cgroupPollMax   = 2 * time.Second
	// oomRetries x oomRetryEvery bounds how long a non-zero exit waits for systemd to notice the
	// emptied cgroup and publish Result=oom-kill.
	oomRetries    = 5
	oomRetryEvery = 50 * time.Millisecond

	softCapOn     = !platformScopes
	softCapEvery  = 5 * time.Second
	softCapSource = func() procstat.Source { return procstat.NewSource("") }
)

// memoryRounding is the most the kernel may round a requested MemoryMax down (page sizes up to 64 KiB).
const memoryRounding = 64 * 1024

// ScopeNonce returns 4 random bytes in hex, for unit names that must never collide.
func ScopeNonce() string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (s Spec) scoped() bool { return scopesOn && s.MemoryMax > 0 }

func (s Spec) softCapped() bool { return softCapOn && !scopesOn && s.MemoryMax > 0 }

// scopeArgv wraps argv (already holding Spec.Prefix) in systemd-run.
func scopeArgv(s Spec, argv []string) []string {
	out := []string{systemdRunBin, "--user", "--scope", "--quiet"}
	if s.SliceName != "" {
		out = append(out, "--slice="+s.SliceName)
	}
	out = append(out, "--unit="+s.ScopeName, "-p", "MemoryMax="+strconv.FormatInt(s.MemoryMax, 10), "--")
	return append(out, argv...)
}

// scopeEnv is the env of systemd-run: Spec.Env plus what it needs to reach the user manager's bus
// (the worker env never carries them). The command inherits it, bwrap masks the bus itself.
func scopeEnv(env []string) []string {
	out := append([]string(nil), env...)
	has := func(k string) bool {
		for _, e := range out {
			if strings.HasPrefix(e, k+"=") {
				return true
			}
		}
		return false
	}
	if !has("XDG_RUNTIME_DIR") {
		dir := os.Getenv("XDG_RUNTIME_DIR")
		if dir == "" {
			dir = "/run/user/" + strconv.Itoa(os.Getuid())
		}
		out = append(out, "XDG_RUNTIME_DIR="+dir)
	}
	if v := os.Getenv("DBUS_SESSION_BUS_ADDRESS"); v != "" && !has("DBUS_SESSION_BUS_ADDRESS") {
		out = append(out, "DBUS_SESSION_BUS_ADDRESS="+v)
	}
	return out
}

// scopeCgroupPath finds the cgroup v2 path in a /proc/<pid>/cgroup body when it ends in
// <scope>.scope.
func scopeCgroupPath(body []byte, scope string) (string, bool) {
	for _, l := range strings.Split(string(body), "\n") {
		p, ok := strings.CutPrefix(strings.TrimSpace(l), "0::")
		if ok && strings.HasSuffix(p, "/"+scope+".scope") {
			return p, true
		}
	}
	return "", false
}

// verifyMemoryMax checks the memory.max the kernel enforces against the requested bytes: at most
// the request and less than 64 KiB below it (page rounding). "max" (no cap) fails.
func verifyMemoryMax(requested int64, body []byte) error {
	txt := strings.TrimSpace(string(body))
	enforced, err := strconv.ParseInt(txt, 10, 64)
	if err != nil {
		return fmt.Errorf("memory.max is %q, not the requested %d", txt, requested)
	}
	if enforced > requested || requested-enforced >= memoryRounding {
		return fmt.Errorf("memory.max is %d, requested %d", enforced, requested)
	}
	return nil
}

// awaitScope polls /proc/<pid>/cgroup (bounded by cgroupPollMax) until the process sits in its
// scope, then verifies that scope's memory.max.
func awaitScope(pid int, s Spec) error {
	deadline := time.Now().Add(cgroupPollMax)
	for {
		if b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cgroup")); err == nil {
			if p, ok := scopeCgroupPath(b, s.ScopeName); ok {
				mm, err := os.ReadFile(filepath.Join(cgroupRoot, filepath.Clean("/"+p), "memory.max"))
				if err != nil {
					return fmt.Errorf("read memory.max of %s.scope: %w", s.ScopeName, err)
				}
				return verifyMemoryMax(s.MemoryMax, mm)
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("process %d did not enter %s.scope within %s", pid, s.ScopeName, cgroupPollMax)
		}
		time.Sleep(cgroupPollEvery)
	}
}

func cgroupUnavailable(why string) error {
	return efkerr.New("CGROUP_UNAVAILABLE", "cannot confine the run to a memory-capped systemd scope: "+why)
}

// systemctlUser runs `systemctl --user args...` and returns trimmed stdout.
func systemctlUser(args ...string) (string, error) {
	cmd := exec.Command(systemctlBin, append([]string{"--user"}, args...)...)
	cmd.Env = scopeEnv(os.Environ())
	out, err := cmd.Output()
	return strings.TrimSpace(string(out)), err
}

// scopeOOM reports whether the scope ended in an OOM kill. It retries briefly while the unit has not
// published a result yet (systemd learns the cgroup emptied asynchronously).
func scopeOOM(scope string) bool {
	for i := 0; ; i++ {
		out, err := systemctlUser("show", scope+".scope", "-p", "Result", "--value")
		if err == nil && out == "oom-kill" {
			return true
		}
		if i >= oomRetries {
			return false
		}
		time.Sleep(oomRetryEvery)
	}
}

// resetScope clears the failed scope so it never lingers (no --collect).
func resetScope(scope string) {
	_, _ = systemctlUser("reset-failed", scope+".scope")
}

// scopeFailure reads what the scope's own pipe holds after systemd-run died, for the error text.
func scopeFailure(r io.Reader) string {
	b, _ := io.ReadAll(io.LimitReader(r, 512))
	return strings.TrimSpace(string(bytes.ToValidUTF8(b, nil)))
}

// rssOver sums the RSS of root's process tree and reports whether it exceeds limit.
func rssOver(src procstat.Source, root int, limit int64) bool {
	procs, err := src.Procs(root)
	if err != nil {
		return false
	}
	var sum int64
	for _, p := range procs {
		sum += p.RSS
	}
	return sum > limit
}

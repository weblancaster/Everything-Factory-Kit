package config

import (
	"fmt"
	"regexp"
	"strconv"
	"time"
)

// MinWorkerStallTimeout is the smallest limits.worker_stall_timeout: a shorter window would kill
// workers that are only thinking or running one tool call.
const MinWorkerStallTimeout = time.Minute

// StallTimeout parses limits.worker_stall_timeout; empty (or unparsable, which Semantic refuses
// first) is 0 = disabled.
func (l Limits) StallTimeout() time.Duration {
	d, err := time.ParseDuration(l.WorkerStallTimeout)
	if err != nil || d < MinWorkerStallTimeout {
		return 0
	}
	return d
}

// stallLimitProblems validates limits.worker_stall_timeout, which JSON Schema cannot.
func stallLimitProblems(c *Config, line func(string) int) []Problem {
	if c.Limits.WorkerStallTimeout == "" {
		return nil
	}
	d, err := time.ParseDuration(c.Limits.WorkerStallTimeout)
	if err != nil {
		return []Problem{{"CONFIG_INVALID", line("/limits/worker_stall_timeout"), "limits.worker_stall_timeout: " + err.Error()}}
	}
	if d < MinWorkerStallTimeout {
		return []Problem{{"CONFIG_INVALID", line("/limits/worker_stall_timeout"), fmt.Sprintf("limits.worker_stall_timeout: %s is below the 1m minimum", c.Limits.WorkerStallTimeout)}}
	}
	return nil
}

// MinDaemonMemoryMax is the smallest limits.daemon_memory_max (256M): below it the daemon cannot run.
const MinDaemonMemoryMax int64 = 256 << 20

var sizeRe = regexp.MustCompile(`^(\d+)([KMGT]?)$`)

// ParseSize reads a size string (`^(\d+)([KMGT]?)$`, 1024-based, no suffix = bytes) into bytes.
func ParseSize(s string) (int64, error) {
	m := sizeRe.FindStringSubmatch(s)
	if m == nil {
		return 0, fmt.Errorf("%q is not a size (digits with an optional K, M, G or T suffix)", s)
	}
	n, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%q is too large", s)
	}
	shift := map[string]uint{"": 0, "K": 10, "M": 20, "G": 30, "T": 40}[m[2]]
	if n > (1<<62)>>shift {
		return 0, fmt.Errorf("%q is too large", s)
	}
	return n << shift, nil
}

// daemonLimitProblems validates the Go-side rules JSON Schema cannot express.
func daemonLimitProblems(c *Config, line func(string) int) []Problem {
	if c.Limits.DaemonMemoryMax == "" {
		return nil
	}
	n, err := ParseSize(c.Limits.DaemonMemoryMax)
	if err != nil {
		return []Problem{{"CONFIG_INVALID", line("/limits/daemon_memory_max"), "limits.daemon_memory_max: " + err.Error()}}
	}
	if n < MinDaemonMemoryMax {
		return []Problem{{"CONFIG_INVALID", line("/limits/daemon_memory_max"), fmt.Sprintf("limits.daemon_memory_max: %s is below the 256M minimum", c.Limits.DaemonMemoryMax)}}
	}
	return nil
}

// Package procstat measures one efk daemon's footprint: CPU (a share of the whole machine), memory
// and the number of processes of the daemon and its descendants, plus the apparent size of the
// factory's workspaces. The daemon publishes no pid, so only the daemon samples itself; it writes
// the result to .factory/locks/daemon.resources.json and `efk overview` only reads that file.
package procstat

import (
	"math"
	"time"
)

// Proc is one row of the process table.
type Proc struct {
	PID, PPID int
	// Start is the start time in clock ticks since boot (0 = unknown). With PID it keys a process
	// across samples, so a reused pid is a new process.
	Start uint64
	RSS   int64         // resident set size, bytes
	CPU   time.Duration // user+system time of the process and of its reaped children
}

// Cgroup is the daemon's own service cgroup (Linux, systemd): exact CPU, anonymous memory and the
// number of processes, escaped (setsid) ones included.
type Cgroup struct {
	CPU   time.Duration
	Anon  int64
	Procs int
}

// Source reads the platform's process data.
type Source interface {
	// Rusage is getrusage(RUSAGE_SELF) and getrusage(RUSAGE_CHILDREN) user+system time.
	Rusage() (self, children time.Duration, err error)
	// Procs returns at least root's live descendants (it may return the whole table).
	Procs(root int) ([]Proc, error)
	// Cgroup reports the daemon's own service cgroup; false when it has none.
	Cgroup() (Cgroup, bool)
}

// Sample is one measurement. CPUPct, MemBytes and Processes are nil until two samples exist.
type Sample struct {
	At        time.Time
	CPUPct    *float64
	MemBytes  *int64
	Processes *int
	MemSource string // "cgroup" (memory.stat anon) or "rss" (summed RSS of the tree, an upper bound)
}

// Sampler turns successive reads of a Source into CPU shares over each window.
type Sampler struct {
	Src   Source
	Root  int // the daemon's pid
	Cores int
	prev  *point
}

type point struct {
	at     time.Time
	cgroup bool
	total  time.Duration
}

// Sample reads the source once. CPU over the window since the previous sample is
// Δ(rusage self+children + live descendants' CPU), or Δ cgroup usage when the daemon has its own
// cgroup. A child that exited mid-window moves its CPU from the live sum into RUSAGE_CHILDREN,
// so it is counted once. A failed read yields a null sample and restarts the window.
func (s *Sampler) Sample(now time.Time) Sample {
	out := Sample{At: now}
	var (
		total time.Duration
		mem   int64
		n     int
		cg    bool
	)
	if c, ok := s.Src.Cgroup(); ok {
		total, mem, n, cg, out.MemSource = c.CPU, c.Anon, c.Procs, true, "cgroup"
	} else {
		self, children, err := s.Src.Rusage()
		if err != nil {
			s.prev = nil
			return out
		}
		procs, err := s.Src.Procs(s.Root)
		if err != nil {
			s.prev = nil
			return out
		}
		total, n, out.MemSource = self+children, 1, "rss"
		for _, p := range tree(procs, s.Root) {
			mem += p.RSS
			if p.PID != s.Root {
				total += p.CPU
				n++
			}
		}
	}
	prev := s.prev
	s.prev = &point{at: now, cgroup: cg, total: total}
	if prev == nil || prev.cgroup != cg || !now.After(prev.at) || s.Cores < 1 {
		return out
	}
	pct := float64(total-prev.total) / float64(now.Sub(prev.at)) / float64(s.Cores) * 100
	pct = math.Round(math.Max(0, math.Min(100, pct))*10) / 10
	out.CPUPct, out.MemBytes, out.Processes = &pct, &mem, &n
	return out
}

// tree is root's row (when present) and every live descendant of root.
func tree(procs []Proc, root int) []Proc {
	kids := map[int][]int{}
	byPID := map[int]Proc{}
	for _, p := range procs {
		byPID[p.PID] = p
		if p.PID != p.PPID {
			kids[p.PPID] = append(kids[p.PPID], p.PID)
		}
	}
	var out []Proc
	if p, ok := byPID[root]; ok {
		out = append(out, p)
	}
	seen := map[int]bool{root: true}
	queue := []int{root}
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		for _, k := range kids[pid] {
			if !seen[k] {
				seen[k] = true
				out = append(out, byPID[k])
				queue = append(queue, k)
			}
		}
	}
	return out
}

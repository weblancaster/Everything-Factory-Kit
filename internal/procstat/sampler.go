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
	// Age is how long the process had run when it was read (0 = unknown: treated as started in
	// the window).
	Age time.Duration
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
	total  time.Duration // cgroup usage (cgroup path only)
	self   time.Duration // getrusage(RUSAGE_SELF)
	kids   time.Duration // getrusage(RUSAGE_CHILDREN)
	procs  map[procKey]procRec
}

// procKey identifies one process across samples: a reused pid has another start time.
type procKey struct {
	pid   int
	start uint64
}

type procRec struct {
	cpu    time.Duration // last observed cumulative CPU, reaped children included
	parent procKey
}

// newSlack absorbs coarse start times (macOS ps: whole seconds) and the read latency when
// deciding whether a process first seen now was born within the window.
const newSlack = time.Second

// Sample reads the source once. With its own cgroup, CPU over the window is Δ cgroup usage.
// Otherwise it is the sum of per-process deltas, keyed by (pid, start):
//   - a process seen in both samples adds its growth (never below 0);
//   - a process first seen now adds its whole CPU time when it was born within the window, else 0
//     (a pid the previous read missed; its deltas count from the next window);
//   - a process that disappeared adds nothing more and its past is never subtracted;
//   - the daemon adds Δ RUSAGE_SELF and Δ RUSAGE_CHILDREN minus the last-observed time of each
//     process that disappeared whose nearest live ancestor is the daemon (re-reported there when
//     it and the gone processes above it were reaped, already counted), at least 0;
//   - likewise a live process's growth is reduced by the last-observed time of each process that
//     disappeared below it with no live process in between (its figure includes reaped
//     children), at least 0.
//
// CPU a process used between the previous sample and its death is lost when no live process in
// the tree reaps it (e.g. a worker's process group killed on cancel): at most one window of it.
// The time subtracted then was never re-reported, so the reaper's figure for that window reads
// low (at least 0): again at most one window.
// A failed read yields a null sample and restarts the window.
func (s *Sampler) Sample(now time.Time) Sample {
	out := Sample{At: now}
	cur := &point{at: now}
	var (
		live []Proc
		mem  int64
		n    int
	)
	if c, ok := s.Src.Cgroup(); ok {
		cur.cgroup, cur.total, mem, n, out.MemSource = true, c.CPU, c.Anon, c.Procs, "cgroup"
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
		cur.self, cur.kids, cur.procs, n, out.MemSource = self, children, map[procKey]procRec{}, 1, "rss"
		live = tree(procs, s.Root)
		start := map[int]uint64{}
		for _, p := range live {
			start[p.PID] = p.Start
		}
		for _, p := range live {
			mem += p.RSS
			if p.PID != s.Root {
				n++
				cur.procs[procKey{p.PID, p.Start}] = procRec{cpu: p.CPU, parent: procKey{p.PPID, start[p.PPID]}}
			}
		}
	}
	prev := s.prev
	s.prev = cur
	if prev == nil || prev.cgroup != cur.cgroup || !now.After(prev.at) || s.Cores < 1 {
		return out
	}
	window := now.Sub(prev.at)
	cpu := cur.total - prev.total
	if !cur.cgroup {
		cpu = s.treeCPU(prev, cur, live, window)
	}
	pct := float64(cpu) / float64(window) / float64(s.Cores) * 100
	pct = math.Round(math.Max(0, math.Min(100, pct))*10) / 10
	out.CPUPct, out.MemBytes, out.Processes = &pct, &mem, &n
	return out
}

// treeCPU is the off-cgroup CPU time of the window from prev to cur (see Sample).
func (s *Sampler) treeCPU(prev, cur *point, live []Proc, window time.Duration) time.Duration {
	reaped := map[procKey]time.Duration{} // live ancestor → last-observed time of its gone descendants
	var daemonReaped time.Duration
	for k, r := range prev.procs {
		if _, ok := cur.procs[k]; ok {
			continue
		}
		// A gone process's time resurfaces in the nearest live ancestor when every gone process
		// between them was reaped by its parent (a worker's shell waits for the harness, the
		// harness for its tools): walk up through the gone ones.
		up, seen := r.parent, map[procKey]bool{k: true}
		for {
			if up.pid == s.Root {
				daemonReaped += r.cpu
				break
			}
			if _, ok := cur.procs[up]; ok {
				reaped[up] += r.cpu
				break
			}
			pr, ok := prev.procs[up]
			if !ok || seen[up] {
				break
			}
			seen[up] = true
			up = pr.parent
		}
	}
	cpu := max(0, cur.self-prev.self) + max(0, cur.kids-prev.kids-daemonReaped)
	for _, p := range live {
		if p.PID == s.Root {
			continue
		}
		k := procKey{p.PID, p.Start}
		if pr, ok := prev.procs[k]; ok {
			cpu += max(0, p.CPU-pr.cpu-reaped[k])
		} else if p.Age <= window+newSlack {
			cpu += p.CPU
		}
	}
	return cpu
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

//go:build linux

package procstat

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Supported reports whether this platform has a Source.
const Supported = true

// NewSource reads /proc. unit is the daemon's systemd unit (`<label>.service`, "" = none): when
// the daemon runs in that cgroup, Cgroup reads it.
func NewSource(unit string) Source {
	return &linuxSource{unit: unit, page: int64(os.Getpagesize())}
}

type linuxSource struct {
	unit string
	page int64
}

func (s *linuxSource) Rusage() (time.Duration, time.Duration, error) { return rusage() }

// Procs walks root's descendants through /proc/<pid>/task/<tid>/children, falling back to every
// /proc/<pid>/stat when the kernel lacks those files. Each process's Age comes from /proc/uptime.
func (s *linuxSource) Procs(root int) ([]Proc, error) {
	out, err := s.procs(root)
	if err != nil {
		return nil, err
	}
	if b, err := os.ReadFile("/proc/uptime"); err == nil {
		if up, ok := parseUptime(b); ok {
			for i := range out {
				out[i].Age = ageAt(up, out[i].Start)
			}
		}
	}
	return out, nil
}

func (s *linuxSource) procs(root int) ([]Proc, error) {
	rootStat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(root), "stat"))
	if err != nil {
		return nil, err
	}
	rp, err := parseStat(rootStat, s.page)
	if err != nil {
		return nil, err
	}
	if _, err := os.Stat(filepath.Join("/proc", strconv.Itoa(root), "task", strconv.Itoa(root), "children")); err != nil {
		all, err := s.scan()
		if err != nil {
			return nil, err
		}
		out := tree(all, root)
		for i := range out {
			s.exactRSS(&out[i])
		}
		return out, nil
	}
	s.exactRSS(&rp)
	out := []Proc{rp}
	queue := []int{root}
	seen := map[int]bool{root: true}
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		for _, k := range children(pid) {
			if seen[k] {
				continue
			}
			seen[k] = true
			b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(k), "stat"))
			if err != nil {
				continue // exited since the parent listed it
			}
			if p, err := parseStat(b, s.page); err == nil {
				s.exactRSS(&p)
				out = append(out, p)
				queue = append(queue, k)
			}
		}
	}
	return out, nil
}

// exactRSS replaces p.RSS with /proc/<pid>/statm resident pages when readable. The stat field is
// the kernel's per-CPU-cached approximation (get_mm_rss): on many-core hosts it drifts by
// megabytes per process either way, while statm, status VmRSS and ps report the exact sum.
func (s *linuxSource) exactRSS(p *Proc) {
	b, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(p.PID), "statm"))
	if err != nil {
		return
	}
	if pages, ok := parseStatm(b); ok {
		p.RSS = pages * s.page
	}
}

// children lists pid's child processes from every thread's children file.
func children(pid int) []int {
	dir := filepath.Join("/proc", strconv.Itoa(pid), "task")
	tasks, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []int
	for _, t := range tasks {
		b, err := os.ReadFile(filepath.Join(dir, t.Name(), "children"))
		if err != nil {
			continue
		}
		for _, f := range strings.Fields(string(b)) {
			if n, err := strconv.Atoi(f); err == nil {
				out = append(out, n)
			}
		}
	}
	return out
}

func (s *linuxSource) scan() ([]Proc, error) {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var out []Proc
	for _, e := range ents {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		b, err := os.ReadFile(filepath.Join("/proc", e.Name(), "stat"))
		if err != nil {
			continue
		}
		if p, err := parseStat(b, s.page); err == nil {
			out = append(out, p)
		}
	}
	return out, nil
}

// Cgroup reads the daemon's cgroup v2 when /proc/self/cgroup ends in its own unit.
func (s *linuxSource) Cgroup() (Cgroup, bool) {
	b, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return Cgroup{}, false
	}
	p := cgroupPath(b, s.unit)
	if p == "" {
		return Cgroup{}, false
	}
	dir := filepath.Join("/sys/fs/cgroup", filepath.Clean(p))
	cpu, err1 := os.ReadFile(filepath.Join(dir, "cpu.stat"))
	mem, err2 := os.ReadFile(filepath.Join(dir, "memory.stat"))
	procs, err3 := os.ReadFile(filepath.Join(dir, "cgroup.procs"))
	if err1 != nil || err2 != nil || err3 != nil {
		return Cgroup{}, false
	}
	usec, ok1 := statField(cpu, "usage_usec")
	anon, ok2 := statField(mem, "anon")
	if !ok1 || !ok2 {
		return Cgroup{}, false
	}
	n := len(bytes.Fields(procs))
	if n < 1 {
		return Cgroup{}, false
	}
	return Cgroup{CPU: time.Duration(usec) * time.Microsecond, Anon: anon, Procs: n}, true
}

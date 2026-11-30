package procstat

import (
	"bufio"
	"bytes"
	"errors"
	"math"
	"strconv"
	"strings"
	"time"
)

// clockTicks is USER_HZ, 100 on every Linux the daemon runs on.
const clockTicks = 100

// parseStat reads /proc/<pid>/stat. comm may hold spaces and parens, so fields are split after
// the last ')'. CPU is utime+stime+cutime+cstime.
func parseStat(b []byte, pageSize int64) (Proc, error) {
	open, end := bytes.IndexByte(b, '('), bytes.LastIndexByte(b, ')')
	if open < 1 || end < open {
		return Proc{}, errors.New("procstat: malformed stat")
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b[:open])))
	if err != nil {
		return Proc{}, err
	}
	f := strings.Fields(string(b[end+1:]))
	// f[0] is field 3 (state): field n is f[n-3].
	if len(f) < 22 {
		return Proc{}, errors.New("procstat: short stat")
	}
	num := func(n int) uint64 { v, _ := strconv.ParseUint(f[n-3], 10, 64); return v }
	ppid, err := strconv.Atoi(f[1])
	if err != nil {
		return Proc{}, err
	}
	ticks := num(14) + num(15) + num(16) + num(17)
	rss, _ := strconv.ParseInt(f[24-3], 10, 64)
	return Proc{PID: pid, PPID: ppid, Start: num(22), RSS: rss * pageSize, CPU: time.Duration(ticks) * time.Second / clockTicks}, nil
}

// parseStatm is the resident pages field (the second) of /proc/<pid>/statm.
func parseStatm(b []byte) (int64, bool) {
	f := strings.Fields(string(b))
	if len(f) < 2 {
		return 0, false
	}
	n, err := strconv.ParseInt(f[1], 10, 64)
	return n, err == nil && n >= 0
}

// cgroupPath is the cgroup v2 path in /proc/self/cgroup when its last element is unit; else "".
func cgroupPath(b []byte, unit string) string {
	if unit == "" {
		return ""
	}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		p, ok := strings.CutPrefix(sc.Text(), "0::")
		if ok && p != "/" && p[strings.LastIndexByte(p, '/')+1:] == unit {
			return p
		}
	}
	return ""
}

// statField is the value of key in a flat-keyed cgroup file (cpu.stat, memory.stat).
func statField(b []byte, key string) (int64, bool) {
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), " ")
		if ok && k == key {
			n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			return n, err == nil
		}
	}
	return 0, false
}

// parsePS reads `ps -axo pid=,ppid=,rss=,time=,lstart=` (rss in KiB; lstart in the C locale,
// e.g. "Thu Nov 26 19:50:00 2026", local time). lstart becomes Start (Unix seconds, which keys
// the process across samples) and Age (now - lstart). Rows without lstart keep both 0; bad lines
// are skipped.
func parsePS(b []byte, now time.Time) []Proc {
	var out []Proc
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) != 4 && len(f) != 9 {
			continue
		}
		pid, e1 := strconv.Atoi(f[0])
		ppid, e2 := strconv.Atoi(f[1])
		rss, e3 := strconv.ParseInt(f[2], 10, 64)
		cpu, ok := parsePSTime(f[3])
		if e1 != nil || e2 != nil || e3 != nil || !ok {
			continue
		}
		p := Proc{PID: pid, PPID: ppid, RSS: rss * 1024, CPU: cpu}
		if len(f) == 9 {
			st, err := time.ParseInLocation("Mon Jan 2 15:04:05 2006", strings.Join(f[4:], " "), time.Local)
			if err != nil {
				continue
			}
			p.Start, p.Age = uint64(st.Unix()), max(0, now.Sub(st))
		}
		out = append(out, p)
	}
	return out
}

// parseUptime is the first field of /proc/uptime: seconds since boot.
func parseUptime(b []byte) (time.Duration, bool) {
	f := strings.Fields(string(b))
	if len(f) < 1 {
		return 0, false
	}
	v, err := strconv.ParseFloat(f[0], 64)
	if err != nil || v < 0 {
		return 0, false
	}
	return time.Duration(math.Round(v*1000)) * time.Millisecond, true
}

// ageAt is how long a process that started at start (clock ticks since boot) has run at uptime.
func ageAt(uptime time.Duration, start uint64) time.Duration {
	return max(0, uptime-time.Duration(start)*time.Second/clockTicks)
}

// parsePSTime reads ps cputime: [[dd-]hh:]mm:ss[.cc].
func parsePSTime(s string) (time.Duration, bool) {
	var days int64
	if d, rest, ok := strings.Cut(s, "-"); ok {
		n, err := strconv.ParseInt(d, 10, 64)
		if err != nil {
			return 0, false
		}
		days, s = n, rest
	}
	parts := strings.Split(s, ":")
	if len(parts) < 2 || len(parts) > 3 {
		return 0, false
	}
	sec, err := strconv.ParseFloat(parts[len(parts)-1], 64)
	if err != nil {
		return 0, false
	}
	total := time.Duration(sec * float64(time.Second))
	mult := time.Minute
	for i := len(parts) - 2; i >= 0; i-- {
		n, err := strconv.ParseInt(parts[i], 10, 64)
		if err != nil {
			return 0, false
		}
		total += time.Duration(n) * mult
		mult *= 60
	}
	return total + time.Duration(days)*24*time.Hour, true
}

// slicePath is the cgroup path of the systemd user slice `slice` (e.g. `efk-a-b.slice`), given the
// path of a unit of the same user manager (…/user@1000.service/app.slice/<unit>). Dashes nest
// slices: efk-a-b.slice lives in /efk.slice/efk-a.slice/. "" when it cannot be derived.
func slicePath(unitPath, slice string) string {
	name, ok := strings.CutSuffix(slice, ".slice")
	if !ok || name == "" {
		return ""
	}
	i := strings.Index(unitPath, ".service/")
	j := strings.LastIndex(unitPath[:max(i, 0)], "/user@")
	if i < 0 || j < 0 {
		return ""
	}
	out := unitPath[:i+len(".service")]
	parts := strings.Split(name, "-")
	for k := range parts {
		out += "/" + strings.Join(parts[:k+1], "-") + ".slice"
	}
	return out
}

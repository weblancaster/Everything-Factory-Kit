package worker

import (
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
)

// StartTime is an opaque identity of process pid's start ("" if unknown or gone): Linux
// /proc/<pid>/stat field 22, else `ps -o lstart=`. Recorded with a pgid so a sweep never
// signals a recycled pid.
func StartTime(pid int) string {
	if pid <= 1 {
		return ""
	}
	if runtime.GOOS == "linux" {
		b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
		if err != nil {
			return ""
		}
		s := string(b)
		i := strings.LastIndexByte(s, ')') // comm may contain spaces
		if i < 0 {
			return ""
		}
		f := strings.Fields(s[i+1:]) // f[0] is field 3
		if len(f) < 20 {
			return ""
		}
		return f[19]
	}
	out, err := exec.Command("ps", "-o", "lstart=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return ""
	}
	return strings.Join(strings.Fields(string(out)), " ")
}

// PgidRecord is the content of a pgid file: "<pgid>\n<leader start time>\n".
func PgidRecord(pgid int) []byte {
	return []byte(strconv.Itoa(pgid) + "\n" + StartTime(pgid) + "\n")
}

// ParsePgidRecord reads a pgid file's content; ok=false if malformed.
func ParsePgidRecord(b []byte) (pgid int, start string, ok bool) {
	lines := strings.SplitN(strings.TrimSpace(string(b)), "\n", 2)
	pg, err := strconv.Atoi(strings.TrimSpace(lines[0]))
	if err != nil || pg <= 1 {
		return 0, "", false
	}
	if len(lines) == 2 {
		start = strings.TrimSpace(lines[1])
	}
	return pg, start, true
}

// SameLeader reports whether pgid's leader is still the process recorded with start time start.
// An empty recorded start can't be verified and never matches.
func SameLeader(pgid int, start string) bool {
	return start != "" && StartTime(pgid) == start
}

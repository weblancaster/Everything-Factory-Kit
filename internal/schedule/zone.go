package schedule

import (
	"os"
	"strings"
	"time"
)

// LocaltimeLink is the symlink LocalZone reads when $TZ names no usable zone. Tests point it elsewhere.
var LocaltimeLink = "/etc/localtime"

// ValidZone loads an IANA zone name. "" and "Local" are not IANA names and are refused, so
// a stored zone means the same thing on every machine.
func ValidZone(name string) (*time.Location, error) {
	if name == "" || name == "Local" {
		return nil, invalid("timezone %q: use an IANA name such as America/Los_Angeles", name)
	}
	loc, err := time.LoadLocation(name)
	if err != nil {
		return nil, invalid("timezone %q: not an IANA zone name", name)
	}
	return loc, nil
}

// LocalZone is this machine's IANA zone: $TZ if it loads and is not "Local"; else the name after
// "zoneinfo/" in the /etc/localtime symlink target; else "UTC".
func LocalZone() string {
	if tz := strings.TrimPrefix(os.Getenv("TZ"), ":"); tz != "" && tz != "Local" {
		if _, err := ValidZone(tz); err == nil {
			return tz
		}
	}
	if target, err := os.Readlink(LocaltimeLink); err == nil {
		if i := strings.LastIndex(target, "zoneinfo/"); i >= 0 {
			if name := target[i+len("zoneinfo/"):]; name != "" {
				if _, err := ValidZone(name); err == nil {
					return name
				}
			}
		}
	}
	return "UTC"
}

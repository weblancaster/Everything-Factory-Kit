package schedule

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLocalZone(t *testing.T) {
	dir := t.TempDir()
	link := filepath.Join(dir, "localtime")
	if err := os.Symlink("/var/db/timezone/zoneinfo/America/Los_Angeles", link); err != nil {
		t.Fatal(err)
	}
	old := LocaltimeLink
	t.Cleanup(func() { LocaltimeLink = old })
	LocaltimeLink = link
	cases := []struct{ tz, want string }{
		{"", "America/Los_Angeles"},
		{"Local", "America/Los_Angeles"},
		{"Not/AZone", "America/Los_Angeles"},
		{"Europe/Paris", "Europe/Paris"},
	}
	for _, c := range cases {
		t.Setenv("TZ", c.tz)
		if got := LocalZone(); got != c.want {
			t.Errorf("TZ=%q: got %q want %q", c.tz, got, c.want)
		}
	}
	t.Setenv("TZ", "")
	LocaltimeLink = filepath.Join(dir, "missing")
	if got := LocalZone(); got != "UTC" {
		t.Errorf("no source: got %q", got)
	}
}

func TestValidZone(t *testing.T) {
	for _, bad := range []string{"", "Local", "Mars/Base"} {
		if _, err := ValidZone(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	if _, err := ValidZone("America/Los_Angeles"); err != nil {
		t.Fatal(err)
	}
}

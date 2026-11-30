//go:build linux

package procstat

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSlicePath(t *testing.T) {
	unit := "/user.slice/user-1000.slice/user@1000.service/app.slice/dev.efk.daemon.api-ab12cd34.service"
	got := slicePath(unit, "efk-dev.efk.daemon.api-ab12cd34.slice")
	want := "/user.slice/user-1000.slice/user@1000.service/efk.slice/efk-dev.efk.daemon.api.slice/efk-dev.efk.daemon.api-ab12cd34.slice"
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
	for _, bad := range [][2]string{{unit, ""}, {unit, "efk-x"}, {"/system.slice/efk.service", "efk-x.slice"}, {"/system.slice/user@1.service", "efk-x.slice"}} {
		if p := slicePath(bad[0], bad[1]); p != "" {
			t.Errorf("slicePath(%q, %q) = %q", bad[0], bad[1], p)
		}
	}
}

// The slice's own cgroup.procs is empty (scopes are its children); every scope's processes count.
func TestReadCgroupDeepCountsScopes(t *testing.T) {
	dir := t.TempDir()
	put := func(rel, body string) {
		p := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	put("cpu.stat", "usage_usec 3000000\n")
	put("memory.stat", "anon 1048576\n")
	put("cgroup.procs", "")
	put("a.scope/cgroup.procs", "10\n11\n")
	put("b.scope/cgroup.procs", "12\n")
	deep, ok := readCgroup(dir, true)
	if !ok || deep.Procs != 3 || deep.Anon != 1<<20 || deep.CPU != 3*time.Second {
		t.Fatalf("%+v %v", deep, ok)
	}
	if shallow, _ := readCgroup(dir, false); shallow.Procs != 0 {
		t.Fatalf("%+v", shallow)
	}
	if _, ok := readCgroup(filepath.Join(dir, "missing"), true); ok {
		t.Fatal("a slice that does not exist yet must read as absent")
	}
}

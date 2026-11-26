package procstat

import (
	"testing"
	"time"
)

func TestParseStat(t *testing.T) {
	// comm with a space and a paren; utime 150 stime 50 cutime 30 cstime 20 (ticks), start 4242, rss 3 pages.
	line := "4101 (my (odd) cmd) S 4100 4101 4101 0 -1 4194304 1 0 0 0 150 50 30 20 20 0 1 0 4242 1000000 3 18446744073709551615"
	p, err := parseStat([]byte(line), 4096)
	if err != nil {
		t.Fatal(err)
	}
	want := Proc{PID: 4101, PPID: 4100, Start: 4242, RSS: 3 * 4096, CPU: 2500 * time.Millisecond}
	if p != want {
		t.Fatalf("%+v want %+v", p, want)
	}
	for _, bad := range []string{"", "12 (x", "12 (x) S"} {
		if _, err := parseStat([]byte(bad), 4096); err == nil {
			t.Fatalf("%q: want error", bad)
		}
	}
}

func TestCgroupPath(t *testing.T) {
	unit := "dev.efk.daemon.api-1a2b3c4d.service"
	cases := map[string]string{
		"0::/user.slice/user-1000.slice/user@1000.service/app.slice/" + unit + "\n":  "/user.slice/user-1000.slice/user@1000.service/app.slice/" + unit,
		"0::/user.slice/user-1000.slice/session-3.scope\n":                           "",
		"0::/user.slice/user-1000.slice/user@1000.service/app.slice/other.service\n": "",
		"12:cpu:/x\n1:name=systemd:/" + unit + "\n":                                  "",
	}
	for in, want := range cases {
		if got := cgroupPath([]byte(in), unit); got != want {
			t.Fatalf("%q: got %q want %q", in, got, want)
		}
	}
	if got := cgroupPath([]byte("0::/a/"+unit+"\n"), ""); got != "" {
		t.Fatal("empty unit must never match")
	}
}

func TestStatField(t *testing.T) {
	b := []byte("usage_usec 1234567\nuser_usec 1\nanon 42\nanon_thp 7\n")
	if v, ok := statField(b, "usage_usec"); !ok || v != 1234567 {
		t.Fatal(v, ok)
	}
	if v, ok := statField(b, "anon"); !ok || v != 42 {
		t.Fatal(v, ok)
	}
	if _, ok := statField(b, "file"); ok {
		t.Fatal("missing key")
	}
}

func TestParsePS(t *testing.T) {
	out := "    1     0  12000   1:02.50\n 4100     1   2048   0:00.03\n 4101  4100    512 1-02:03:04.00\nbad line\n"
	ps := parsePS([]byte(out))
	if len(ps) != 3 {
		t.Fatalf("%+v", ps)
	}
	if ps[0] != (Proc{PID: 1, PPID: 0, RSS: 12000 * 1024, CPU: 62500 * time.Millisecond}) {
		t.Fatalf("%+v", ps[0])
	}
	if ps[1].CPU != 30*time.Millisecond || ps[1].RSS != 2048*1024 {
		t.Fatalf("%+v", ps[1])
	}
	if ps[2].CPU != (24*3600+2*3600+3*60+4)*time.Second {
		t.Fatalf("%+v", ps[2])
	}
}

func TestParseStatm(t *testing.T) {
	if n, ok := parseStatm([]byte("436080 38 37 11423 0 160321 0\n")); !ok || n != 38 {
		t.Fatalf("%d %v", n, ok)
	}
	for _, bad := range []string{"", "12", "12 x"} {
		if _, ok := parseStatm([]byte(bad)); ok {
			t.Fatalf("%q: want not ok", bad)
		}
	}
}

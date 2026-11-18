package registry

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func tmpReg(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "efk", "factories.json")
	t.Setenv("EFK_FACTORIES", p)
	return p
}

func TestPathPrecedence(t *testing.T) {
	t.Setenv("EFK_FACTORIES", "")
	t.Setenv("EFK_USER_CONFIG", "")
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("HOME", "/h")
	if got := Path(); got != "/h/.config/efk/factories.json" {
		t.Fatal(got)
	}
	t.Setenv("XDG_CONFIG_HOME", "/x")
	if got := Path(); got != "/x/efk/factories.json" {
		t.Fatal(got)
	}
	t.Setenv("EFK_USER_CONFIG", "/u/c/config.yaml")
	if got := Path(); got != "/u/c/factories.json" {
		t.Fatal(got)
	}
	t.Setenv("EFK_FACTORIES", "/f/reg.json")
	if got := Path(); got != "/f/reg.json" {
		t.Fatal(got)
	}
}

func TestIDMatchesTypeScript(t *testing.T) {
	// sha256("/Users/michaellancaster/Code/Everything-Factory-Kit")[:8], the id the TS efk wrote.
	if got := IDFor("/Users/michaellancaster/Code/Everything-Factory-Kit"); got != "efk-99870ef6" {
		t.Fatal(got)
	}
}

func TestReadMissingIsEmptyAndCreatesNothing(t *testing.T) {
	p := tmpReg(t)
	f, err := Read()
	if err != nil || len(f.Factories) != 0 {
		t.Fatal(f, err)
	}
	if _, err := os.Stat(filepath.Dir(p)); !os.IsNotExist(err) {
		t.Fatal("read created the registry dir")
	}
}

const tsFile = `{
  "version": 1,
  "factories": [
    {
      "id": "efk-99870ef6",
      "name": "Everything-Factory-Kit",
      "root": "/Users/x/Code/Everything-Factory-Kit",
      "watch_port": 4747,
      "created_at": "2026-11-12T23:15:25.881Z",
      "updated_at": "2026-11-17T23:50:58.426Z"
    }
  ]
}
`

func TestRoundTripIsByteIdentical(t *testing.T) {
	p := tmpReg(t)
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	_ = os.WriteFile(p, []byte(tsFile), 0o600)
	f, err := Read()
	if err != nil {
		t.Fatal(err)
	}
	got, err := Encode(f)
	if err != nil || string(got) != tsFile {
		t.Fatalf("%v\n%s", err, got)
	}
}

func TestCorrupt(t *testing.T) {
	p := tmpReg(t)
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	for _, body := range []string{
		`nope`, `[]`, `{"version":2,"factories":[]}`, `{"version":1}`,
		`{"version":1,"factories":[{"id":"a","name":"n","root":"rel","watch_port":1,"created_at":"2026-11-12T23:15:25.881Z","updated_at":"2026-11-12T23:15:25.881Z"}]}`,
		`{"version":1,"factories":[{"id":"a","name":"n","root":"/r","watch_port":0,"created_at":"2026-11-12T23:15:25.881Z","updated_at":"2026-11-12T23:15:25.881Z"}]}`,
		`{"version":1,"factories":[{"id":"a","name":"n","root":"/r","watch_port":1,"created_at":"x","updated_at":"2026-11-12T23:15:25.881Z"}]}`,
		`{"version":1,"factories":[{"id":"a","name":"n","root":"/r","watch_port":1,"created_at":"2026-11-12T23:15:25.881Z","updated_at":"2026-11-12T23:15:25.881Z"},{"id":"b","name":"n","root":"/r","watch_port":2,"created_at":"2026-11-12T23:15:25.881Z","updated_at":"2026-11-12T23:15:25.881Z"}]}`,
	} {
		_ = os.WriteFile(p, []byte(body), 0o600)
		if _, err := Read(); err == nil || !strings.Contains(err.Error(), "REGISTRY_CORRUPT") {
			t.Fatalf("%s: %v", body, err)
		}
	}
}

func TestUpsertForgetReassign(t *testing.T) {
	p := tmpReg(t)
	root := t.TempDir()
	e, err := Upsert(root)
	if err != nil {
		t.Fatal(err)
	}
	real, _ := filepath.EvalSymlinks(root)
	if e.Root != real || e.ID != IDFor(real) || e.Name != filepath.Base(real) || e.WatchPort < DefaultPort {
		t.Fatal(e)
	}
	if _, err := time.Parse(tsLayout, e.CreatedAt); err != nil || !strings.HasSuffix(e.CreatedAt, "Z") || len(e.CreatedAt) != 24 {
		t.Fatal(e.CreatedAt)
	}
	st, _ := os.Stat(p)
	if st.Mode().Perm() != 0o600 {
		t.Fatal(st.Mode())
	}
	again, _ := Upsert(root)
	if again.CreatedAt != e.CreatedAt || again.WatchPort != e.WatchPort {
		t.Fatal(again)
	}
	f, _ := Read()
	if len(f.Factories) != 1 {
		t.Fatal(f)
	}
	r, err := ReassignPort(e.ID)
	if err != nil || r.WatchPort == e.WatchPort {
		t.Fatal(r, err)
	}
	if _, err := ReassignPort("nope"); err == nil || !strings.Contains(err.Error(), "FACTORY_UNKNOWN") {
		t.Fatal(err)
	}
	if _, err := Forget(e.ID); err != nil {
		t.Fatal(err)
	}
	if f, _ := Read(); len(f.Factories) != 0 {
		t.Fatal(f)
	}
	if _, err := os.Stat(p + ".lock"); !os.IsNotExist(err) {
		t.Fatal("lock left behind")
	}
}

func TestLockBusyTimesOut(t *testing.T) {
	p := tmpReg(t)
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	// A lock held by a live process (us) on this host is never broken.
	host, _ := os.Hostname()
	_ = os.WriteFile(p+".lock", []byte(`{"pid":`+itoa(os.Getpid())+`,"host":"`+host+`","started_at":"x"}`), 0o600)
	old := lockWait
	lockWait = 50 * time.Millisecond
	defer func() { lockWait = old }()
	if _, err := Upsert(t.TempDir()); err == nil || !strings.Contains(err.Error(), "BOARD_LOCKED") {
		t.Fatal(err)
	}
}

func TestStaleLockIsBroken(t *testing.T) {
	p := tmpReg(t)
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	host, _ := os.Hostname()
	_ = os.WriteFile(p+".lock", []byte(`{"pid":999999,"host":"`+host+`","started_at":"x"}`), 0o600)
	if _, err := Upsert(t.TempDir()); err != nil {
		t.Fatal(err)
	}
}

func itoa(i int) string { return strconv.Itoa(i) }

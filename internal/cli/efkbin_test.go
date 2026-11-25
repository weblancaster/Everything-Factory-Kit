package cli

import (
	"debug/buildinfo"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

// efkEnv is a factory with fakeServices, a temp HOME and swapped efk seams. builds maps an efk
// path to its build settings; a path without an entry is "not a Go binary".
type efkEnv struct {
	t      *testing.T
	dir    string // the factory's .factory
	root   string
	home   string
	this   string
	builds map[string]map[string]string
}

func newEfkEnv(t *testing.T, goos string) *efkEnv {
	t.Helper()
	fakeServices(t, goos)
	e := &efkEnv{t: t, home: os.Getenv("HOME"), builds: map[string]map[string]string{}}
	e.root = newRepo(t, t.TempDir(), "api")
	e.dir = filepath.Join(e.root, ".factory")
	e.this = e.file("this/efk", "this bytes")
	oldPath, oldRead := efkThisPath, efkReadBuild
	t.Cleanup(func() { efkThisPath, efkReadBuild = oldPath, oldRead })
	efkThisPath = func() string { return e.this }
	efkReadBuild = func(p string) (*buildinfo.BuildInfo, error) {
		s, ok := e.builds[p]
		if !ok {
			return nil, errors.New("not a Go binary")
		}
		bi := &debug.BuildInfo{}
		for k, v := range s {
			bi.Settings = append(bi.Settings, debug.BuildSetting{Key: k, Value: v})
		}
		return bi, nil
	}
	return e
}

// file writes body under a temp dir and returns the absolute path.
func (e *efkEnv) file(rel, body string) string {
	e.t.Helper()
	p := filepath.Join(e.t.TempDir(), rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		e.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		e.t.Fatal(err)
	}
	return p
}

func (e *efkEnv) build(path, rev, modified, at string) {
	m := map[string]string{}
	for k, v := range map[string]string{"vcs.revision": rev, "vcs.modified": modified, "vcs.time": at} {
		if v != "" {
			m[k] = v
		}
	}
	e.builds[path] = m
}

func (e *efkEnv) spec() serviceSpec {
	sp, err := serviceFor(e.dir, e.root)
	if err != nil {
		e.t.Fatal(err)
	}
	return sp
}

func (e *efkEnv) writeFile(p, body string) {
	e.t.Helper()
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		e.t.Fatal(err)
	}
}

// service installs a service file whose program line is exec (systemd ExecStart value) or bin
// (launchd first ProgramArguments string, XML-escaped by the caller).
func (e *efkEnv) systemd(execLine string) {
	e.writeFile(e.spec().File, "[Service]\n"+execLine+"\nRestart=on-failure\n")
}

func (e *efkEnv) launchd(first string) {
	e.writeFile(e.spec().File, `<plist><dict><key>ProgramArguments</key><array><string>`+first+`</string><string>daemon</string></array></dict></plist>`)
}

func (e *efkEnv) syncCmd() string {
	return e.this + " install-self --to " + filepath.Join(e.home, ".efk", "bin") + " --restart-daemons"
}

const (
	tOld = "2026-11-23T04:21:23Z"
	tNew = "2026-11-24T01:50:09Z"
)

func TestEfkBinExecStartForms(t *testing.T) {
	for _, tc := range []struct{ name, line string }{
		{"quoted", `ExecStart="@BIN@" daemon --dir /x`},
		{"unquoted", `ExecStart=@BIN@ daemon --dir /x`},
		{"leading whitespace", "  \tExecStart=\"@BIN@\" daemon --dir /x"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEfkEnv(t, "linux")
			daemon := e.file("d/efk", "daemon bytes")
			e.build(e.this, "aaaaaaa1111", "", tNew)
			e.build(daemon, "aaaaaaa1111", "", tNew)
			e.systemd(strings.ReplaceAll(tc.line, "@BIN@", daemon))
			r := efkBinFor(e.dir)
			if !r.Installed || r.Path != daemon || r.Differs || r.Fix != "" {
				t.Fatalf("%+v", r)
			}
			if r.Build != "aaaaaaa "+tNew || r.ThisBuild != r.Build || r.ThisEfk != e.this {
				t.Fatalf("%+v", r)
			}
		})
	}
}

func TestEfkBinQuotedPathWithSpace(t *testing.T) {
	e := newEfkEnv(t, "linux")
	daemon := e.file("my dir/efk", "d")
	e.build(daemon, "bbbbbbb", "", tNew)
	e.build(e.this, "bbbbbbb", "", tNew)
	e.systemd(`ExecStart="` + daemon + `" daemon --dir /x`)
	if r := efkBinFor(e.dir); r.Path != daemon || r.Differs {
		t.Fatalf("%+v", r)
	}
}

func TestEfkBinLaunchdEscapedPath(t *testing.T) {
	e := newEfkEnv(t, "darwin")
	daemon := e.file("a&b/efk", "d")
	e.build(daemon, "ccccccc", "", tNew)
	e.build(e.this, "ccccccc", "", tNew)
	e.launchd(strings.ReplaceAll(daemon, "&", "&amp;"))
	if r := efkBinFor(e.dir); r.Path != daemon || r.Differs {
		t.Fatalf("%+v", r)
	}
}

func TestEfkBinLegacyOnly(t *testing.T) {
	e := newEfkEnv(t, "linux")
	daemon := e.file("d/efk", "d")
	e.build(daemon, "ddddddd", "", tNew)
	e.build(e.this, "ddddddd", "", tNew)
	sp := e.spec()
	if len(sp.Legacy) != 0 {
		t.Fatal("unexpected legacy")
	}
	legacy := filepath.Join(filepath.Dir(sp.File), "io.everythingfactory."+registry.IDFor(e.root)+".service")
	e.writeFile(legacy, "[Service]\nExecStart=\""+daemon+"\" daemon --dir "+e.dir+"\n")
	if len(e.spec().Legacy) != 1 {
		t.Fatalf("legacy not found: %+v", e.spec())
	}
	r := efkBinFor(e.dir)
	if !r.Installed || r.Path != daemon || r.Differs {
		t.Fatalf("%+v", r)
	}
}

func TestEfkBinFirstWordNotEfk(t *testing.T) {
	e := newEfkEnv(t, "linux")
	e.build(e.this, "eeeeeee", "", tNew)
	e.systemd(`ExecStart="/usr/bin/env" efk daemon --dir /x`)
	r := efkBinFor(e.dir)
	if !r.Installed || r.Path != "" || !r.Differs || r.Fix != shellWords(e.this, "install-self", "--to", filepath.Join(e.home, ".efk", "bin"), "--restart-daemons") {
		t.Fatalf("%+v", r)
	}
	c := diagDaemonEfk(e.dir)
	if c.Status != diagWarn || !strings.HasPrefix(c.Detail, "daemon runs unknown (") || c.Fix != "Run `"+e.syncCmd()+"`" {
		t.Fatalf("%+v", c)
	}
}

func TestEfkBinNoService(t *testing.T) {
	e := newEfkEnv(t, "linux")
	c := diagDaemonEfk(e.dir)
	if c.Status != diagOK || c.Detail != "no daemon service installed" || c.Fix != "" {
		t.Fatalf("%+v", c)
	}
	if r := efkBinFor(e.dir); r.Installed {
		t.Fatalf("%+v", r)
	}
}

func TestEfkBinSameBytesAndEqualRevisions(t *testing.T) {
	e := newEfkEnv(t, "linux")
	daemon := e.file("d/efk", "this bytes") // same bytes, neither is a Go binary
	e.systemd(`ExecStart="` + daemon + `" daemon`)
	r := efkBinFor(e.dir)
	if r.Differs || !strings.HasPrefix(r.Build, "sha256:") || len(r.Build) != len("sha256:")+12 {
		t.Fatalf("%+v", r)
	}
	if c := diagDaemonEfk(e.dir); c.Status != diagOK || c.Detail != "daemon runs "+daemon+" ("+r.Build+"), the same build as this efk" {
		t.Fatalf("%+v", c)
	}
	// Equal revisions, different bytes: ok.
	e.build(e.this, "1234567890", "", tNew)
	e.build(daemon, "1234567890", "", tNew)
	_ = os.WriteFile(daemon, []byte("other bytes"), 0o755)
	if r := efkBinFor(e.dir); r.Differs {
		t.Fatalf("%+v", r)
	}
	// Different bytes, no revision: differs.
	delete(e.builds, e.this)
	delete(e.builds, daemon)
	if r := efkBinFor(e.dir); !r.Differs {
		t.Fatalf("%+v", r)
	}
}

func TestEfkBinNewerSides(t *testing.T) {
	e := newEfkEnv(t, "linux")
	daemon := e.file("d/efk", "d")
	e.systemd(`ExecStart="` + daemon + `" daemon`)

	// this efk newer: sync command.
	e.build(e.this, "1111111", "", tNew)
	e.build(daemon, "2222222", "", tOld)
	r := efkBinFor(e.dir)
	if !r.Differs || r.Older || r.Fix != e.syncCmd() {
		t.Fatalf("%+v", r)
	}
	c := diagDaemonEfk(e.dir)
	want := "daemon runs " + daemon + " (2222222 " + tOld + "); this efk is " + e.this + " (1111111 " + tNew + ")"
	if c.Status != diagWarn || c.Detail != want || c.Fix != "Run `"+e.syncCmd()+"`" {
		t.Fatalf("%+v", c)
	}

	// daemon's efk newer: older-CLI command.
	e.build(e.this, "1111111", "", tOld)
	e.build(daemon, "2222222", "", tNew)
	r = efkBinFor(e.dir)
	if !r.Differs || !r.Older || r.Fix != daemon+" install-self" {
		t.Fatalf("%+v", r)
	}
	c = diagDaemonEfk(e.dir)
	if c.Status != diagWarn || !strings.HasSuffix(c.Detail, "; this efk is the older build") || c.Fix != "Run `"+daemon+" install-self`" {
		t.Fatalf("%+v", c)
	}
}

func TestEfkBinMissingDaemonEfk(t *testing.T) {
	e := newEfkEnv(t, "linux")
	e.build(e.this, "1111111", "", tNew)
	gone := filepath.Join(e.home, "gone", "efk")
	e.systemd(`ExecStart="` + gone + `" daemon`)
	r := efkBinFor(e.dir)
	if !r.Differs || r.Path != gone || r.Build != "missing" || r.Fix != e.syncCmd() {
		t.Fatalf("%+v", r)
	}
	if c := diagDaemonEfk(e.dir); c.Status != diagWarn || c.Detail != "daemon runs "+gone+" (missing); this efk is "+e.this+" (1111111 "+tNew+")" {
		t.Fatalf("%+v", c)
	}
}

func TestEfkBinBuildLabels(t *testing.T) {
	e := newEfkEnv(t, "linux")
	p := e.file("x/efk", "plain bytes")
	for _, tc := range []struct{ name, rev, mod, at, want string }{
		{"short revision", "abc", "", tNew, "abc " + tNew},
		{"exactly seven", "abcdefg", "", "", "abcdefg"},
		{"long and dirty", "c6c6a36deadbeef", "true", tOld, "c6c6a36-dirty " + tOld},
		{"modified false", "c6c6a36deadbeef", "false", tOld, "c6c6a36 " + tOld},
		{"no time", "c6c6a36deadbeef", "", "", "c6c6a36"},
		{"unparsable time", "c6c6a36deadbeef", "", "yesterday", "c6c6a36 yesterday"},
	} {
		e.build(p, tc.rev, tc.mod, tc.at)
		if got := readEfkBuild(p).label; got != tc.want {
			t.Errorf("%s: %q want %q", tc.name, got, tc.want)
		}
	}
	// Settings without a revision: a hash label.
	e.builds[p] = map[string]string{"vcs.time": tNew}
	if got := readEfkBuild(p).label; !strings.HasPrefix(got, "sha256:") {
		t.Errorf("no revision: %q", got)
	}
	// Not a Go binary, and a path that cannot be read.
	delete(e.builds, p)
	if got := readEfkBuild(p).label; !strings.HasPrefix(got, "sha256:") || len(got) != 19 {
		t.Errorf("not a Go binary: %q", got)
	}
	if got := readEfkBuild(filepath.Join(e.home, "nope")).label; got != "missing" {
		t.Errorf("unreadable: %q", got)
	}
	// The real reader on a text file does not panic and gives a hash label.
	efkReadBuild = buildinfo.ReadFile
	if got := readEfkBuild(p).label; !strings.HasPrefix(got, "sha256:") {
		t.Errorf("real reader: %q", got)
	}
}

func TestEfkBinFixKeepsSyncWithoutParsableTimes(t *testing.T) {
	for _, tc := range []struct{ name, thisAt, daemonAt string }{
		{"missing time", "", tNew},
		{"daemon missing time", tNew, ""},
		{"unparsable time", "soon", tNew},
		{"equal times", tNew, tNew},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEfkEnv(t, "linux")
			daemon := e.file("d/efk", "d")
			e.systemd(`ExecStart="` + daemon + `" daemon`)
			e.build(e.this, "1111111", "", tc.thisAt)
			e.build(daemon, "2222222", "", tc.daemonAt)
			r := efkBinFor(e.dir)
			if !r.Differs || r.Older || r.Fix != e.syncCmd() {
				t.Fatalf("%+v", r)
			}
		})
	}
}

func TestEfkBinPrintedCommandQuoting(t *testing.T) {
	e := newEfkEnv(t, "linux")
	home := filepath.Join(t.TempDir(), "h o'me")
	t.Setenv("HOME", home)
	e.home = home
	e.this = e.file("it's here/efk", "this")
	daemon := e.file("d/efk", "d")
	e.build(e.this, "1111111", "", tNew)
	e.build(daemon, "2222222", "", tOld)
	e.systemd(`ExecStart="` + daemon + `" daemon`)
	esc := func(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
	want := esc(e.this) + " install-self --to " + esc(filepath.Join(home, ".efk", "bin")) + " --restart-daemons"
	if r := efkBinFor(e.dir); r.Fix != want {
		t.Fatalf("got  %s\nwant %s", r.Fix, want)
	}
	if got := shellWords("/a/b-c_d@e%f+g=h:i,j.k", "it's", "", "a b"); got != `/a/b-c_d@e%f+g=h:i,j.k 'it'\''s' '' 'a b'` {
		t.Fatalf("%s", got)
	}
}

// The builds ms-a2 had when this work was first planned.
func TestEfkBinMs2Drift(t *testing.T) {
	e := newEfkEnv(t, "linux")
	daemon := e.file("efk-bin/efk", "c6c6a36")
	e.systemd(`ExecStart="` + daemon + `" daemon --dir ` + e.dir)
	e.build(e.this, "8820493deadbeef", "false", "2026-11-24T01:50:09Z")
	e.build(daemon, "c6c6a36deadbeef", "true", "2026-11-23T04:21:23Z")
	c := diagDaemonEfk(e.dir)
	if c.Status != diagWarn || !strings.Contains(c.Detail, "c6c6a36-dirty 2026-11-23T04:21:23Z") ||
		!strings.Contains(c.Detail, "8820493 2026-11-24T01:50:09Z") ||
		!strings.Contains(c.Fix, e.this+" install-self --to "+e.home+"/.efk/bin --restart-daemons") {
		t.Fatalf("%+v", c)
	}
}

func TestEfkBinWritesNothingUnderFactory(t *testing.T) {
	e := newEfkEnv(t, "linux")
	daemon := e.file("d/efk", "d")
	e.systemd(`ExecStart="` + daemon + `" daemon`)
	before := listTree(t, e.dir)
	efkBinFor(e.dir)
	diagDaemonEfk(e.dir)
	if after := listTree(t, e.dir); after != before {
		t.Fatalf("changed:\n%s\n--\n%s", before, after)
	}
}

func listTree(t *testing.T, dir string) string {
	t.Helper()
	var b strings.Builder
	_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err == nil {
			b.WriteString(p + " " + info.ModTime().String() + "\n")
		}
		return nil
	})
	return b.String()
}

func TestDaemonStatusEfkBin(t *testing.T) {
	e := newEfkEnv(t, "linux")
	status := func() map[string]any {
		t.Helper()
		c, out, er := run(t, nil, "daemon", "status", "--dir", e.dir)
		if c != 0 {
			t.Fatal(er)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(out), &m); err != nil {
			t.Fatal(out)
		}
		return m
	}
	m := status()
	if _, ok := m["efk_bin"]; ok {
		t.Fatalf("efk_bin without a service: %v", m)
	}
	for _, k := range []string{"installed", "file", "label", "running", "service", "legacy", "in_flight"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("missing %s", k)
		}
	}

	daemon := e.file("d/efk", "d")
	e.build(e.this, "1111111", "", tNew)
	e.build(daemon, "2222222", "", tOld)
	e.systemd(`ExecStart="` + daemon + `" daemon`)
	m = status()
	b, ok := m["efk_bin"].(map[string]any)
	if !ok {
		t.Fatalf("no efk_bin: %v", m)
	}
	wantBin := map[string]any{"path": daemon, "build": "2222222 " + tOld, "this_efk": e.this,
		"this_build": "1111111 " + tNew, "differs": true, "fix": e.syncCmd()}
	if len(b) != len(wantBin) {
		t.Fatalf("keys: %v", b)
	}
	for k, v := range wantBin {
		if b[k] != v {
			t.Fatalf("%s: %v want %v", k, b[k], v)
		}
	}
	if m["installed"] != true || m["in_flight"] != float64(0) {
		t.Fatalf("existing keys changed: %v", m)
	}

	// Legacy-only: the key is present, with the legacy file's program.
	_ = os.Remove(e.spec().File)
	sp := e.spec()
	legacy := filepath.Join(filepath.Dir(sp.File), "io.everythingfactory."+registry.IDFor(e.root)+".service")
	e.writeFile(legacy, "[Service]\nExecStart=\""+daemon+"\" daemon --dir "+e.dir+"\n")
	m = status()
	if b, ok := m["efk_bin"].(map[string]any); !ok || b["path"] != daemon || m["installed"] != false {
		t.Fatalf("legacy only: %v", m)
	}
}

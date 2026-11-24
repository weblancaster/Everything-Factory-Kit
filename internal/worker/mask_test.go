package worker

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// fakeFS answers exists() from a path → isDir map.
func fakeFS(m map[string]bool) func(string) (bool, bool) {
	return func(p string) (bool, bool) { d, ok := m[p]; return d, ok }
}

func envOf(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

var maskBase = []string{"--die-with-parent", "--unshare-pid", "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc"}

func unsetArgs() []string {
	var a []string
	for _, k := range []string{"SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"} {
		a = append(a, "--unsetenv", k)
	}
	return a
}

func TestMaskArgs(t *testing.T) {
	everything := map[string]bool{
		"/h/.ssh": true, "/h/.config/gh": true, "/g": true, "/x/gh": true, "/h/.cache/git/credential": true,
		"/h/.git-credential-cache": true, "/run/user/1000": true,
		"/h/.git-credentials": false, "/h/.config/git/credentials": false, "/h/.netrc": false,
	}
	for _, c := range []struct {
		name string
		env  map[string]string
		fs   map[string]bool
		want []string // the mount args between maskBase and the unsets
	}{
		{"every location exists", map[string]string{"GH_CONFIG_DIR": "/g", "XDG_CONFIG_HOME": "/x"}, everything, []string{
			"--tmpfs", "/h/.ssh", "--tmpfs", "/h/.config/gh", "--tmpfs", "/g", "--tmpfs", "/x/gh",
			"--tmpfs", "/h/.cache/git/credential", "--tmpfs", "/h/.git-credential-cache", "--tmpfs", "/run/user/1000",
			"--ro-bind", "/dev/null", "/h/.git-credentials", "--ro-bind", "/dev/null", "/h/.config/git/credentials",
			"--ro-bind", "/dev/null", "/h/.netrc"}},
		{"missing paths are skipped", nil, map[string]bool{"/h/.ssh": true, "/h/.netrc": false}, []string{
			"--tmpfs", "/h/.ssh", "--ro-bind", "/dev/null", "/h/.netrc"}},
		{"GH_CONFIG_DIR and XDG_CONFIG_HOME only when set", nil, everything, []string{
			"--tmpfs", "/h/.ssh", "--tmpfs", "/h/.config/gh", "--tmpfs", "/h/.cache/git/credential",
			"--tmpfs", "/h/.git-credential-cache", "--tmpfs", "/run/user/1000",
			"--ro-bind", "/dev/null", "/h/.git-credentials", "--ro-bind", "/dev/null", "/h/.config/git/credentials",
			"--ro-bind", "/dev/null", "/h/.netrc"}},
		{"the existing path's type decides", nil, map[string]bool{"/h/.ssh": false, "/h/.netrc": true}, []string{
			"--ro-bind", "/dev/null", "/h/.ssh", "--tmpfs", "/h/.netrc"}},
		{"relative env paths are dropped", map[string]string{"GH_CONFIG_DIR": "rel", "XDG_CONFIG_HOME": "x"}, map[string]bool{"rel": true, "x/gh": true}, nil},
		{"duplicates once", map[string]string{"GH_CONFIG_DIR": "/h/.config/gh/", "XDG_CONFIG_HOME": "/h/.config"}, map[string]bool{"/h/.config/gh": true}, []string{
			"--tmpfs", "/h/.config/gh"}},
		{"nothing exists", map[string]string{"GH_CONFIG_DIR": "/g"}, map[string]bool{}, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := maskArgs("/h", 1000, envOf(c.env), fakeFS(c.fs))
			want := append(append(append([]string(nil), maskBase...), c.want...), unsetArgs()...)
			if !slices.Equal(got, want) {
				t.Fatalf("got  %q\nwant %q", got, want)
			}
		})
	}
	// No home: only the runtime dir is considered (MaskPrefix refuses an empty HOME before this).
	got := maskArgs("", 42, envOf(nil), func(string) (bool, bool) { return true, true })
	if want := append(append(append([]string(nil), maskBase...), "--tmpfs", "/run/user/42"), unsetArgs()...); !slices.Equal(got, want) {
		t.Fatalf("no home: %q", got)
	}
}

func TestLocationsAndMaskedEnv(t *testing.T) {
	l := Locations("/h", 7, envOf(map[string]string{"GH_CONFIG_DIR": "/g", "XDG_CONFIG_HOME": "/x"}))
	if !slices.Equal(l.Dirs, []string{"/h/.ssh", "/h/.config/gh", "/g", "/x/gh", "/h/.cache/git/credential", "/h/.git-credential-cache"}) ||
		l.Runtime != "/run/user/7" || !slices.Equal(l.Files, []string{"/h/.git-credentials", "/h/.config/git/credentials", "/h/.netrc"}) {
		t.Fatalf("%+v", l)
	}
	if len(l.All()) != 10 {
		t.Fatalf("all %q", l.All())
	}
	if l := Locations("/h", 7, envOf(map[string]string{"GH_CONFIG_DIR": "/run/user/7"})); len(l.All()) != 8 {
		t.Fatalf("runtime listed twice: %q", l.All())
	}
	env := MaskedEnv()
	env[0] = "changed"
	if MaskedEnv()[0] != "SSH_AUTH_SOCK" || len(MaskedEnv()) != 7 {
		t.Fatalf("%q", MaskedEnv())
	}
}

// stubMask swaps MaskPrefix's seams for one test; t.Cleanup restores them, so tests do not
// depend on their order.
func stubMask(t *testing.T, goOS string, look func(string) (string, error), pr func([]string) error) {
	t.Helper()
	oldOS, oldLook, oldProbe := goos, lookPath, probe
	t.Cleanup(func() { goos, lookPath, probe = oldOS, oldLook, oldProbe })
	goos, lookPath, probe = goOS, look, pr
}

func TestMaskPrefixBuildsFromCurrentStateEachCall(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("GH_CONFIG_DIR", "")
	t.Setenv("XDG_CONFIG_HOME", "")
	if err := os.Mkdir(filepath.Join(home, ".ssh"), 0o700); err != nil {
		t.Fatal(err)
	}
	looks := 0
	var probed [][]string
	stubMask(t, "linux",
		func(name string) (string, error) { looks++; return "/opt/bin/" + name, nil },
		func(argv []string) error { probed = append(probed, argv); return nil })
	p1, err := MaskPrefix()
	if err != nil {
		t.Fatal(err)
	}
	if p1[0] != "/opt/bin/bwrap" || p1[len(p1)-1] != "--" || !strings.Contains(strings.Join(p1, " "), "--tmpfs "+filepath.Join(home, ".ssh")) {
		t.Fatalf("%q", p1)
	}
	if len(probed) != 1 || !slices.Equal(probed[0], append(slices.Clone(p1), "true")) {
		t.Fatalf("probe %q", probed)
	}
	// Nothing is cached: a credential file created afterwards is masked by the next call.
	if err := os.WriteFile(filepath.Join(home, ".netrc"), []byte("machine x"), 0o600); err != nil {
		t.Fatal(err)
	}
	p2, err := MaskPrefix()
	if err != nil {
		t.Fatal(err)
	}
	if looks != 2 || len(probed) != 2 || !strings.Contains(strings.Join(p2, " "), "--ro-bind /dev/null "+filepath.Join(home, ".netrc")) {
		t.Fatalf("looks %d probes %d prefix %q", looks, len(probed), p2)
	}
	// A relative GH_CONFIG_DIR is masked at its absolute path.
	t.Chdir(home)
	if err := os.Mkdir("ghcfg", 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GH_CONFIG_DIR", "ghcfg")
	p3, err := MaskPrefix()
	if err != nil || !strings.Contains(strings.Join(p3, " "), "--tmpfs "+filepath.Join(home, "ghcfg")) {
		t.Fatalf("%v %q", err, p3)
	}
}

func TestMaskPrefixFailsClosed(t *testing.T) {
	ok := func(name string) (string, error) { return "/usr/bin/" + name, nil }
	pass := func([]string) error { return nil }
	for _, c := range []struct {
		name, os, home string
		look           func(string) (string, error)
		probe          func([]string) error
		want           string
	}{
		{"not linux", "darwin", "/h", ok, pass, "darwin"},
		{"bwrap missing", "linux", "/h", func(string) (string, error) {
			return "", errors.New(`exec: "bwrap": executable file not found in $PATH`)
		}, pass, "bwrap not found"},
		{"relative bwrap", "linux", "/h", func(string) (string, error) { return "bin/bwrap", nil }, pass, "relative path"},
		{"probe fails", "linux", "/h", ok, func([]string) error {
			return errors.New("exit status 1: bwrap: setting up uid map: Permission denied")
		}, "setting up uid map: Permission denied"},
		{"no HOME", "linux", "", ok, pass, "HOME"},
		{"relative HOME", "linux", "home", ok, pass, "HOME"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Setenv("HOME", c.home)
			stubMask(t, c.os, c.look, c.probe)
			p, err := MaskPrefix()
			var ee *efkerr.Error
			if p != nil || !errors.As(err, &ee) || ee.Code != "SANDBOX_UNAVAILABLE" || !strings.Contains(ee.Message, c.want) || ee.Remediation == "" {
				t.Fatalf("%q %v", p, err)
			}
		})
	}
}

func TestProbeMaskReportsOutputTail(t *testing.T) {
	skipWindows(t)
	err := probeMask([]string{"/bin/sh", "-c", "echo 'bwrap: No permissions to create new namespace' >&2; exit 1", "--", "true"})
	if err == nil || !strings.Contains(err.Error(), "No permissions to create new namespace") {
		t.Fatalf("%v", err)
	}
	if err := probeMask([]string{"/bin/sh", "-c", "exit 0"}); err != nil {
		t.Fatal(err)
	}
	if s := tailText(strings.Repeat("x", 500)+"\nend of it\n", 20); !strings.HasPrefix(s, "…") || !strings.HasSuffix(s, "end of it") || strings.Contains(s, "\n") {
		t.Fatalf("%q", s)
	}
}

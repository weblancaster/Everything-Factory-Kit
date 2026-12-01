package worker

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func identity(p string) string { return p }

func fullInput(t *testing.T) seatbeltInput {
	t.Helper()
	env := map[string]string{"GH_CONFIG_DIR": "/g", "XDG_CONFIG_HOME": "/x", "SSH_AUTH_SOCK": "/tmp/agent.sock"}
	return seatbeltInputFor("/h", envOf(env), ControlPaths{GitCommonDir: "/r/.git", ServeDir: "/h/.efk/serve", RegistryDir: "/h/.config/efk", Executable: "/opt/efk"})
}

// Every rule is emitted for paths that do not exist.
func TestSeatbeltProfileExactTextForAbsentPaths(t *testing.T) {
	got, err := seatbeltProfile(fullInput(t), identity)
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Join([]string{
		"(version 1)",
		"(allow default)",
		`(deny file-read* file-write* (subpath "/h/.ssh"))`,
		`(deny file-read* file-write* (subpath "/h/.config/gh"))`,
		`(deny file-read* file-write* (subpath "/g"))`,
		`(deny file-read* file-write* (subpath "/x/gh"))`,
		`(deny file-read* file-write* (subpath "/h/.cache/git/credential"))`,
		`(deny file-read* file-write* (subpath "/h/.git-credential-cache"))`,
		`(deny file-read* file-write* (literal "/h/.git-credentials"))`,
		`(deny file-read* file-write* (literal "/h/.config/git/credentials"))`,
		`(deny file-read* file-write* (literal "/h/.netrc"))`,
		`(deny file-read* file-write* (literal "/tmp/agent.sock"))`,
		`(deny network-outbound (remote unix-socket (path-literal "/tmp/agent.sock")))`,
		`(deny file-write* (subpath "/r/.git/hooks"))`,
		`(deny file-write* (subpath "/h/.efk"))`,
		`(deny file-write* (subpath "/h/.efk/serve"))`,
		`(deny file-write* (subpath "/h/.config/efk"))`,
		`(deny file-write* (subpath "/h/Library/LaunchAgents"))`,
		`(deny file-write* (literal "/r/.git/config"))`,
		`(deny file-write* (literal "/r/.git/config.worktree"))`,
		`(deny file-write* (literal "/h/.gitconfig"))`,
		`(deny file-write* (literal "/h/.config/git/config"))`,
		`(deny file-write* (literal "/x/git/config"))`,
		`(deny file-write* (literal "/h/.local/bin/efk"))`,
		`(deny file-write* (literal "/opt/efk"))`,
		"",
	}, "\n")
	if got != want {
		t.Fatalf("profile:\n%s\nwant:\n%s", got, want)
	}
	if strings.Contains(got, "Keychains") || strings.Contains(got, "mach-lookup") {
		t.Fatal("the profile must not deny Keychains or mach services")
	}
}

func TestSeatbeltProfileNoAgentSockMeansNoNetworkRule(t *testing.T) {
	in := seatbeltInputFor("/h", envOf(nil), ControlPaths{})
	got, err := seatbeltProfile(in, identity)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(got, "network-outbound") || strings.Contains(got, "agent") {
		t.Fatalf("unexpected rule:\n%s", got)
	}
	if !strings.HasPrefix(got, "(version 1)\n(allow default)\n") {
		t.Fatalf("header:\n%s", got)
	}
	if strings.Contains(got, "git/config\"))\n(deny file-write* (literal \"/x") {
		t.Fatal("XDG rule without XDG_CONFIG_HOME")
	}
}

func TestSeatbeltProfileRelativeAgentSockIsIgnored(t *testing.T) {
	in := seatbeltInputFor("/h", envOf(map[string]string{"SSH_AUTH_SOCK": "rel.sock"}), ControlPaths{})
	if in.AgentSock != "" {
		t.Fatalf("AgentSock %q", in.AgentSock)
	}
}

func TestSeatbeltProfileCanonicalizesSymlinkedTempDir(t *testing.T) {
	real := t.TempDir()
	if r, err := filepath.EvalSymlinks(real); err == nil {
		real = r
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(real, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	// Existing ancestor behind a symlink, absent remainder.
	if got, want := canonicalPath(filepath.Join(link, "a", "b", ".gitconfig")), filepath.Join(real, "a", "b", ".gitconfig"); got != want {
		t.Fatalf("canonicalPath = %q, want %q", got, want)
	}
	// Existing path itself.
	if got := canonicalPath(link); got != real {
		t.Fatalf("canonicalPath(link) = %q, want %q", got, real)
	}
	in := seatbeltInput{CredDirs: []string{filepath.Join(link, ".ssh")}, ControlFiles: []string{filepath.Join(link, ".gitconfig")}}
	got, err := seatbeltProfile(in, canonicalPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(got, link) {
		t.Fatalf("profile still names the symlink %q:\n%s", link, got)
	}
	for _, rule := range []string{
		`(deny file-read* file-write* (subpath "` + filepath.Join(real, ".ssh") + `"))`,
		`(deny file-write* (literal "` + filepath.Join(real, ".gitconfig") + `"))`,
	} {
		if !strings.Contains(got, rule+"\n") {
			t.Fatalf("missing %s in:\n%s", rule, got)
		}
	}
}

func TestSeatbeltProfileEscapesStrings(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{`/a b`, `"/a b"`},
		{`/a"b`, `"/a\"b"`},
		{`/a\b`, `"/a\\b"`},
		{"/a\nb", `"/a\nb"`},
		{"/a\tb\rc", `"/a\tb\rc"`},
		{`/ünï/☃`, `"/ünï/☃"`},
		{`/a") (allow default) ("`, `"/a\") (allow default) (\""`},
	} {
		got, err := sbString(c.in)
		if err != nil || got != c.want {
			t.Errorf("sbString(%q) = %q, %v; want %q", c.in, got, err, c.want)
		}
	}
	if _, err := sbString("/a\x00b"); err == nil {
		t.Error("NUL must be refused")
	}
	if _, err := seatbeltProfile(seatbeltInput{CredDirs: []string{"/a\x01b"}}, identity); err == nil {
		t.Error("a control character in a rule path must fail the profile")
	}
	got, err := seatbeltProfile(seatbeltInput{CredDirs: []string{`/x") (allow file-read* (subpath "/`}}, identity)
	if err != nil || strings.Count(got, "\n") != 3 {
		t.Fatalf("an injected quote must stay inside one rule: %v\n%s", err, got)
	}
}

func TestSeatbeltProfileDeduplicates(t *testing.T) {
	in := seatbeltInput{CredDirs: []string{"/a", "/a"}, ControlDirs: []string{"/b", "/b"}}
	got, _ := seatbeltProfile(in, identity)
	if strings.Count(got, `"/a"`) != 1 || strings.Count(got, `"/b"`) != 1 {
		t.Fatalf("%s", got)
	}
}

func TestSeatbeltProfilePrefixUnsetsEnvWithEnvU(t *testing.T) {
	p := seatbeltPrefix("PROFILE")
	want := []string{"/usr/bin/sandbox-exec", "-p", "PROFILE", "--", "/usr/bin/env"}
	for _, k := range []string{"SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"} {
		want = append(want, "-u", k)
	}
	want = append(want, "--")
	if !slices.Equal(p, want) {
		t.Fatalf("prefix %q\nwant   %q", p, want)
	}
}

// MaskPrefix on darwin probes /usr/bin/true through the prefix and fails closed.
func TestSeatbeltProfileMaskPrefixDispatchAndFailClosed(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "") // hosted runners set it, which adds an 8th masked location
	t.Setenv("SSH_AUTH_SOCK", "")
	var probed [][]string
	stubMask(t, "darwin", func(name string) (string, error) { return name, nil },
		func(argv []string) error { probed = append(probed, argv); return nil })
	p, err := MaskPrefix(MaskOpts{})
	if err != nil {
		t.Fatal(err)
	}
	if p[0] != "/usr/bin/sandbox-exec" || p[1] != "-p" || p[3] != "--" || p[4] != "/usr/bin/env" || p[len(p)-1] != "--" {
		t.Fatalf("%q", p)
	}
	if len(probed) != 1 || !slices.Equal(probed[0], append(slices.Clone(p), "/usr/bin/true")) {
		t.Fatalf("probe %q", probed)
	}
	if !IsSeatbeltPrefix(p) || MaskedLocationCount(p) != 7 {
		t.Fatalf("count %d", MaskedLocationCount(p))
	}

	stubMask(t, "darwin", func(string) (string, error) { return "", os.ErrNotExist }, func([]string) error { return nil })
	if p, err := MaskPrefix(MaskOpts{}); p != nil || err == nil || !strings.Contains(err.Error(), "sandbox-exec") {
		t.Fatalf("missing sandbox-exec: %q %v", p, err)
	}
	stubMask(t, "darwin", func(n string) (string, error) { return n, nil }, func([]string) error { return os.ErrPermission })
	if p, err := MaskPrefix(MaskOpts{}); p != nil || err == nil || !strings.Contains(err.Error(), "probe failed") {
		t.Fatalf("probe failure: %q %v", p, err)
	}
}

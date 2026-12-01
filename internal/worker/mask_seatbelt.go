package worker

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The macOS credential mask: /usr/bin/sandbox-exec (Seatbelt, deprecated by Apple but still shipped)
// running `/usr/bin/env -u <VAR>... -- <cmd>`. This file only builds the profile and the prefix, so
// its tests run on every OS; MaskPrefix dispatches here on darwin.
//
// Seatbelt rules are path based, so every rule is emitted whether or not the path exists yet (a
// worker cannot create a missing ~/.gitconfig under it), and every path is canonicalized first
// (/var/folders/... is /private/var/folders/... to the kernel). macOS Keychain and securityd are
// deliberately not denied: `gh` keyring tokens and harness logins live there (SECURITY.md).

const (
	seatbeltExec  = "/usr/bin/sandbox-exec"
	seatbeltEnv   = "/usr/bin/env"
	seatbeltProbe = "/usr/bin/true"
)

// seatbeltInput is what a profile is made of. All paths are absolute and not yet canonical.
type seatbeltInput struct {
	CredDirs     []string // read and write denied, subpath
	CredFiles    []string // read and write denied, literal
	AgentSock    string   // SSH_AUTH_SOCK: file access denied (literal) and connect(2) denied; "" = unset
	ControlDirs  []string // write denied, subpath
	ControlFiles []string // write denied, literal

	// FactoryDir is the .factory directory: writes denied (subpath), then WritableDirs allowed on
	// top. Seatbelt's last matching rule wins, so the allow lines must come after the deny.
	FactoryDir   string
	WritableDirs []string // RunDir, ArtifactsDir
}

// seatbeltInputFor derives the input from home and env (read as Locations does) and cp.
func seatbeltInputFor(home string, env func(string) string, cp ControlPaths) seatbeltInput {
	l := Locations(home, 0, env, cp)
	in := seatbeltInput{CredDirs: l.Dirs, CredFiles: l.Files}
	if s := filepath.Clean(env("SSH_AUTH_SOCK")); env("SSH_AUTH_SOCK") != "" && filepath.IsAbs(s) {
		in.AgentSock = s
	}
	under := func(rel ...string) string {
		if home == "" {
			return ""
		}
		return filepath.Join(append([]string{home}, rel...)...)
	}
	dir := func(p string) {
		if p != "" && filepath.IsAbs(p) {
			in.ControlDirs = append(in.ControlDirs, filepath.Clean(p))
		}
	}
	file := func(p string) {
		if p != "" && filepath.IsAbs(p) {
			in.ControlFiles = append(in.ControlFiles, filepath.Clean(p))
		}
	}
	if cp.GitCommonDir != "" {
		dir(filepath.Join(cp.GitCommonDir, "hooks"))
		file(filepath.Join(cp.GitCommonDir, "config"))
		file(filepath.Join(cp.GitCommonDir, "config.worktree"))
	}
	file(under(".gitconfig"))
	file(under(".config", "git", "config"))
	if x := env("XDG_CONFIG_HOME"); x != "" {
		file(filepath.Join(x, "git", "config"))
	}
	dir(under(".efk"))
	dir(cp.ServeDir)
	dir(cp.RegistryDir)
	file(under(".local", "bin", "efk"))
	file(cp.Executable)
	dir(under("Library", "LaunchAgents"))
	return in
}

// canonicalPath resolves symlinks in the deepest existing ancestor of p and appends the rest, so
// a rule matches the path the kernel sees whether or not p exists.
func canonicalPath(p string) string {
	p = filepath.Clean(p)
	rest := ""
	for cur := p; ; {
		if _, err := os.Lstat(cur); err == nil {
			if r, err := filepath.EvalSymlinks(cur); err == nil {
				return filepath.Join(r, rest)
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return p
		}
		rest = filepath.Join(filepath.Base(cur), rest)
		cur = parent
	}
}

// sbString quotes s as a Seatbelt string literal. Control characters other than \n, \r and \t
// cannot be quoted faithfully, so they are an error (a rule for a different path would be worse).
func sbString(s string) (string, error) {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '\\':
			b.WriteString(`\\`)
		case r == '"':
			b.WriteString(`\"`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20 || r == 0x7f:
			return "", fmt.Errorf("path %q has a control character a Seatbelt string cannot hold", s)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String(), nil
}

// seatbeltProfile renders in as profile text: one rule per line, each path canonicalized with
// canon (canonicalPath in production), duplicates once, in a fixed order.
func seatbeltProfile(in seatbeltInput, canon func(string) string) (string, error) {
	var b strings.Builder
	b.WriteString("(version 1)\n(allow default)\n")
	seen := map[string]bool{}
	var firstErr error
	emit := func(format, matcher, p string) {
		if p == "" || firstErr != nil {
			return
		}
		q, err := sbString(canon(p))
		if err != nil {
			firstErr = err
			return
		}
		line := fmt.Sprintf(format, strings.Replace(matcher, "%s", q, 1))
		if !seen[line] {
			seen[line] = true
			b.WriteString(line + "\n")
		}
	}
	const rw, w, net = "(deny file-read* file-write* %s)", "(deny file-write* %s)", "(deny network-outbound (remote unix-socket %s))"
	for _, p := range in.CredDirs {
		emit(rw, "(subpath %s)", p)
	}
	for _, p := range in.CredFiles {
		emit(rw, "(literal %s)", p)
	}
	if in.AgentSock != "" {
		emit(rw, "(literal %s)", in.AgentSock)
		emit(net, "(path-literal %s)", in.AgentSock)
	}
	for _, p := range in.ControlDirs {
		emit(w, "(subpath %s)", p)
	}
	for _, p := range in.ControlFiles {
		emit(w, "(literal %s)", p)
	}
	if in.FactoryDir != "" {
		emit(w, "(subpath %s)", in.FactoryDir)
		for _, p := range in.WritableDirs {
			emit("(allow file-write* %s)", "(subpath %s)", p)
		}
	}
	return b.String(), firstErr
}

// seatbeltPrefix is the argv prefix for profile: sandbox-exec, then env unsetting every masked
// variable, ending in "--" so the command follows.
func seatbeltPrefix(profile string) []string {
	prefix := []string{seatbeltExec, "-p", profile, "--", seatbeltEnv}
	for _, k := range maskedEnv {
		prefix = append(prefix, "-u", k)
	}
	return append(prefix, "--")
}

// seatbeltMaskPrefix builds, and probes with /usr/bin/true, the macOS mask for opts.
func seatbeltMaskPrefix(opts MaskOpts, home string) ([]string, error) {
	if _, err := lookPath(seatbeltExec); err != nil {
		return nil, unavailable(seatbeltExec + " not found: " + err.Error())
	}
	in := seatbeltInputFor(home, absEnv, CurrentControlPaths(opts))
	if opts.FactoryDir != "" && filepath.IsAbs(opts.FactoryDir) {
		in.FactoryDir = filepath.Clean(opts.FactoryDir)
		for _, p := range []string{opts.RunDir, opts.ArtifactsDir} {
			if filepath.IsAbs(p) {
				in.WritableDirs = append(in.WritableDirs, filepath.Clean(p))
			}
		}
	}
	profile, err := seatbeltProfile(in, canonicalPath)
	if err != nil {
		return nil, unavailable("cannot build the Seatbelt profile: " + err.Error())
	}
	prefix := seatbeltPrefix(profile)
	if err := probe(append(append([]string(nil), prefix...), seatbeltProbe)); err != nil {
		return nil, unavailable("the sandbox-exec probe failed: " + err.Error())
	}
	return prefix, nil
}

// MaskedLocationCount is how many credential locations a MaskPrefix result masks (bwrap tmpfs
// dirs and /dev/null files, or Seatbelt read-and-write denies), not counting the control plane.
func MaskedLocationCount(prefix []string) int {
	n := 0
	if len(prefix) > 2 && prefix[0] == seatbeltExec && prefix[1] == "-p" {
		for _, l := range strings.Split(prefix[2], "\n") {
			if strings.HasPrefix(l, "(deny file-read* file-write* ") {
				n++
			}
		}
		return n
	}
	for i, a := range prefix {
		if a == "--tmpfs" || (a == "--ro-bind" && i+1 < len(prefix) && prefix[i+1] == "/dev/null") {
			n++
		}
	}
	return n
}

// IsSeatbeltPrefix reports whether prefix is the macOS mask.
func IsSeatbeltPrefix(prefix []string) bool { return len(prefix) > 0 && prefix[0] == seatbeltExec }

package worker

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
	"github.com/weblancaster/Everything-Factory-Kit/internal/serve"
)

// maskedEnv are the variables unset inside the mask: the ssh agent socket, GitHub tokens and
// askpass helpers.
var maskedEnv = []string{"SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"}

// MaskedEnv lists the variables credential masking unsets.
func MaskedEnv() []string { return slices.Clone(maskedEnv) }

// MaskLocations are the credential locations masking covers. The promise is exactly these.
type MaskLocations struct {
	Dirs    []string // ~/.ssh, ~/.config/gh, $GH_CONFIG_DIR, $XDG_CONFIG_HOME/gh, git credential-cache dirs
	Runtime string   // /run/user/<uid>: agent and keyring sockets, the session bus
	Files   []string // ~/.git-credentials, ~/.config/git/credentials, ~/.netrc
	// ReadOnly is EFK's control plane, bound read-only (--ro-bind p p) when it exists: git hooks
	// and config, the global git config, EFK's installed binary and serve dir, the factory
	// registry and the systemd user units. It is not a credential location, so All omits it.
	ReadOnly []string
}

// ControlPaths are the control-plane inputs Locations cannot derive from home and env alone.
type ControlPaths struct {
	GitCommonDir string // `git rev-parse --git-common-dir` (absolute); "" = no git control plane to bind
	ServeDir     string // serve.Dir()
	RegistryDir  string // filepath.Dir(registry.Path())
	Executable   string // the symlink-resolved running binary (os.Executable())

	// FactoryDir is the factory's .factory directory, bound read-only; RunDir and ArtifactsDir are
	// the run's own directories under it, bound read-write on top. All "" = no .factory binds.
	FactoryDir, RunDir, ArtifactsDir string
}

// CurrentControlPaths resolves ControlPaths for opts from this process: serve.Dir() (EFK_SERVE_DIR),
// filepath.Dir(registry.Path()) (EFK_FACTORIES, EFK_USER_CONFIG) and os.Executable() with symlinks
// resolved. A value that cannot be resolved is left empty (not bound).
func CurrentControlPaths(opts MaskOpts) ControlPaths {
	cp := ControlPaths{GitCommonDir: opts.GitCommonDir, RegistryDir: filepath.Dir(registry.Path()),
		FactoryDir: opts.FactoryDir, RunDir: opts.RunDir, ArtifactsDir: opts.ArtifactsDir}
	if d, err := serve.Dir(); err == nil {
		cp.ServeDir = d
	}
	if exe, err := os.Executable(); err == nil {
		if r, err := filepath.EvalSymlinks(exe); err == nil {
			exe = r
		}
		cp.Executable = exe
	}
	return cp
}

// All is every credential location in mask order (Dirs, Runtime, Files), each once.
func (l MaskLocations) All() []string {
	var out []string
	for _, p := range append(append(append([]string(nil), l.Dirs...), l.Runtime), l.Files...) {
		if p != "" && !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	return out
}

// Locations lists the masked locations for home, uid and env (GH_CONFIG_DIR, XDG_CONFIG_HOME are
// read through it; unset means not listed), plus the read-only control plane for cp. Relative
// paths are dropped (a mount target must be absolute) and duplicates keep their first place. The
// paths may not exist.
func Locations(home string, uid int, env func(string) string, cp ControlPaths) MaskLocations {
	seen := map[string]bool{}
	keep := func(out []string, p string) []string {
		if p = filepath.Clean(p); !filepath.IsAbs(p) || seen[p] {
			return out
		}
		seen[p] = true
		return append(out, p)
	}
	underHome := func(rel ...string) string {
		if home == "" {
			return ""
		}
		return filepath.Join(append([]string{home}, rel...)...)
	}
	var l MaskLocations
	l.Dirs = keep(l.Dirs, underHome(".ssh"))
	l.Dirs = keep(l.Dirs, underHome(".config", "gh"))
	if d := env("GH_CONFIG_DIR"); d != "" {
		l.Dirs = keep(l.Dirs, d)
	}
	if d := env("XDG_CONFIG_HOME"); d != "" {
		l.Dirs = keep(l.Dirs, filepath.Join(d, "gh"))
	}
	l.Dirs = keep(l.Dirs, underHome(".cache", "git", "credential"))
	l.Dirs = keep(l.Dirs, underHome(".git-credential-cache"))
	l.Runtime = "/run/user/" + strconv.Itoa(uid)
	l.Files = keep(l.Files, underHome(".git-credentials"))
	l.Files = keep(l.Files, underHome(".config", "git", "credentials"))
	l.Files = keep(l.Files, underHome(".netrc"))

	// Control plane, read-only. Keep objects/, refs/, worktrees/<task>/ and logs/ writable: git
	// commits in a worker need them.
	ro := map[string]bool{}
	add := func(p string) {
		if p = filepath.Clean(p); p != "" && filepath.IsAbs(p) && !ro[p] {
			ro[p] = true
			l.ReadOnly = append(l.ReadOnly, p)
		}
	}
	if cp.GitCommonDir != "" {
		add(filepath.Join(cp.GitCommonDir, "hooks"))
		add(filepath.Join(cp.GitCommonDir, "config"))
		add(filepath.Join(cp.GitCommonDir, "config.worktree"))
	}
	xdg := env("XDG_CONFIG_HOME")
	if home != "" {
		add(filepath.Join(home, ".gitconfig"))
		add(filepath.Join(home, ".config", "git", "config"))
	}
	if xdg != "" {
		add(filepath.Join(xdg, "git", "config"))
	}
	if home != "" {
		add(filepath.Join(home, ".efk"))
	}
	if cp.ServeDir != "" {
		add(cp.ServeDir)
	}
	if home != "" {
		add(filepath.Join(home, ".local", "bin", "efk"))
	}
	if cp.Executable != "" {
		add(cp.Executable)
	}
	if cp.RegistryDir != "" {
		add(cp.RegistryDir)
	}
	if home != "" {
		add(filepath.Join(home, ".config", "systemd", "user"))
	}
	if xdg != "" {
		add(filepath.Join(xdg, "systemd", "user"))
	}
	return l
}

// CurrentLocations is Locations for this process: $HOME, its uid, and GH_CONFIG_DIR /
// XDG_CONFIG_HOME as absolute paths. MaskPrefix masks the ones that exist.
func CurrentLocations() MaskLocations {
	return Locations(os.Getenv("HOME"), os.Getuid(), absEnv, CurrentControlPaths(MaskOpts{}))
}

// maskArgs returns the bwrap arguments that mask the credential locations, in a fixed order: the
// host root shared read-write with fresh /dev and /proc, an empty tmpfs over each existing
// directory, /dev/null bound read-only over each existing file, each existing control-plane path
// bound read-only over itself, and the masked env unset. Paths that do not exist are skipped,
// never created: bwrap cannot protect a path that is absent from a `--bind / /` root.
func maskArgs(home string, uid int, env func(string) string, exists func(string) (isDir, ok bool), cp ControlPaths) []string {
	args := []string{"--die-with-parent", "--unshare-pid", "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc"}
	l := Locations(home, uid, env, cp)
	for _, p := range l.All() {
		switch isDir, ok := exists(p); {
		case !ok:
		case isDir:
			args = append(args, "--tmpfs", p)
		default:
			args = append(args, "--ro-bind", "/dev/null", p)
		}
	}
	for _, p := range l.ReadOnly {
		if _, ok := exists(p); ok {
			args = append(args, "--ro-bind", p, p)
		}
	}
	// .factory is read-only (events.jsonl, efk.yaml, locks, blobs); only the run's own directories
	// are writable again, bound after it so they sit on top. The kernel writes the board for the
	// worker over EFK_KERNEL_SOCK (/tmp is bound, so the socket stays reachable).
	if cp.FactoryDir != "" && filepath.IsAbs(cp.FactoryDir) {
		if _, ok := exists(cp.FactoryDir); ok {
			args = append(args, "--ro-bind", cp.FactoryDir, cp.FactoryDir)
			for _, w := range []string{cp.RunDir, cp.ArtifactsDir} {
				if _, ok := exists(w); ok && filepath.IsAbs(w) {
					args = append(args, "--bind", w, w)
				}
			}
		}
	}
	for _, k := range maskedEnv {
		args = append(args, "--unsetenv", k)
	}
	return args
}

// MaskPrefix's seams; tests swap them.
var (
	goos     = runtime.GOOS
	lookPath = exec.LookPath
	probe    = probeMask
)

// MaskOpts is what MaskPrefix needs to know about the run it masks. Zero values are allowed.
type MaskOpts struct {
	GitCommonDir string // absolute `git rev-parse --git-common-dir` of a code factory's checkout; "" for folder factories
	FactoryDir   string // the factory's .factory directory (absolute): read-only under the mask; "" = not masked
	RunDir       string // the run's own directory: writable under FactoryDir (must exist)
	ArtifactsDir string // the run's artifacts directory: writable under FactoryDir (must exist)
}

// MaskPrefix returns the argv prefix that runs a command with the credential locations masked:
// [bwrap (absolute), args..., "--"] on Linux, [/usr/bin/sandbox-exec -p <profile> -- /usr/bin/env
// -u VAR... --] on macOS (mask_seatbelt.go). Nothing is cached: every call resolves bwrap, reads HOME,
// the uid, GH_CONFIG_DIR and XDG_CONFIG_HOME, checks which paths exist now, and runs the prefix
// once with `true`. Any failure is SANDBOX_UNAVAILABLE; callers refuse to start the process.
func MaskPrefix(opts MaskOpts) ([]string, error) {
	if goos != "linux" && goos != "darwin" {
		return nil, unavailable("credential masking needs Linux with bubblewrap or macOS with sandbox-exec; this host runs " + goos)
	}
	home := os.Getenv("HOME")
	if !filepath.IsAbs(home) {
		return nil, unavailable(fmt.Sprintf("HOME (%q) is not an absolute path, so the credential locations under it cannot be masked", home))
	}
	if goos == "darwin" {
		return seatbeltMaskPrefix(opts, home)
	}
	bin, err := lookPath("bwrap")
	if err != nil {
		return nil, unavailable("bwrap not found: " + err.Error())
	}
	if !filepath.IsAbs(bin) {
		return nil, unavailable("bwrap resolved to a relative path: " + bin)
	}
	prefix := append([]string{bin}, maskArgs(home, os.Getuid(), absEnv, statPath, CurrentControlPaths(opts))...)
	prefix = append(prefix, "--")
	if err := probe(append(slices.Clone(prefix), "true")); err != nil {
		return nil, unavailable("the bwrap probe failed: " + err.Error())
	}
	return prefix, nil
}

func unavailable(msg string) error { return efkerr.New("SANDBOX_UNAVAILABLE", msg) }

// absEnv reads an env var as an absolute path (relative values resolve against the cwd, as the
// tools reading them would from here).
func absEnv(k string) string {
	v := os.Getenv(k)
	if v == "" || filepath.IsAbs(v) {
		return v
	}
	if a, err := filepath.Abs(v); err == nil {
		return a
	}
	return v
}

// statPath reports whether p exists (following symlinks, as a mount does) and is a directory.
func statPath(p string) (isDir, ok bool) {
	st, err := os.Stat(p)
	if err != nil {
		return false, false
	}
	return st.IsDir(), true
}

// probeMask runs argv (a mask prefix plus `true`) with a 10 s limit. The error carries the tail of
// what bwrap printed.
func probeMask(argv []string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return errors.New("timed out after 10s")
	}
	if err == nil {
		return nil
	}
	if tail := tailText(out.String(), 400); tail != "" {
		return fmt.Errorf("%v: %s", err, tail)
	}
	return err
}

// tailText is the last n bytes of s (valid UTF-8), trimmed, on one line.
func tailText(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) > n {
		s = "…" + strings.ToValidUTF8(s[len(s)-n:], "")
	}
	return strings.Join(strings.Fields(s), " ")
}

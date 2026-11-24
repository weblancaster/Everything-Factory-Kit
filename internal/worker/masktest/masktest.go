// Package masktest is the credential fixture for the masking integration tests: a temp HOME with
// a credential in every masked location class, and a shell probe that reports how many bytes of
// each it can read and which masked variables are still set. Test-only; nothing else imports it.
package masktest

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// Fixture is a temp HOME (and GH_CONFIG_DIR, XDG_CONFIG_HOME) holding a credential in every
// masked location class.
type Fixture struct {
	Home, GHConfigDir, XDGConfigHome string
	Files                            map[string]string // probe name → credential file
	Runtime                          string            // /run/user/<uid>
	Vars                             []string          // the masked variables, each set to x in Env
	Env                              []string          // worker env: PATH, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME, Vars
}

// New writes the fixture and points this process's HOME, GH_CONFIG_DIR and XDG_CONFIG_HOME at it
// (t.Setenv), so a MaskPrefix built afterwards masks these paths. vars are the masked variables.
func New(t testing.TB, vars []string) Fixture {
	t.Helper()
	root := t.TempDir()
	f := Fixture{
		Home:          filepath.Join(root, "home"),
		GHConfigDir:   filepath.Join(root, "gh-config-dir"),
		XDGConfigHome: filepath.Join(root, "xdg-config"),
		Runtime:       "/run/user/" + strconv.Itoa(os.Getuid()),
		Vars:          vars,
	}
	f.Files = map[string]string{
		"ssh_id_test":         filepath.Join(f.Home, ".ssh", "id_test"),
		"ssh_deploy_key":      filepath.Join(f.Home, ".ssh", "deploy_key"), // a key not named id_*
		"gh_hosts":            filepath.Join(f.Home, ".config", "gh", "hosts.yml"),
		"git_credentials":     filepath.Join(f.Home, ".git-credentials"),
		"xdg_git_credentials": filepath.Join(f.Home, ".config", "git", "credentials"),
		"netrc":               filepath.Join(f.Home, ".netrc"),
		"cache_socket":        filepath.Join(f.Home, ".cache", "git", "credential", "socket"), // a file standing in for the socket
		"legacy_cache_socket": filepath.Join(f.Home, ".git-credential-cache", "socket"),
		"gh_config_dir_hosts": filepath.Join(f.GHConfigDir, "hosts.yml"),
		"xdg_gh_hosts":        filepath.Join(f.XDGConfigHome, "gh", "hosts.yml"),
	}
	body := map[string]string{
		"ssh_id_test":         "fake private key for the masking test\n",
		"ssh_deploy_key":      "deploy key fixture\n",
		"gh_hosts":            "github.com:\n    oauth_token: x\n",
		"git_credentials":     "https://u:x@github.com\n",
		"xdg_git_credentials": "https://u:x@github.com\n",
		"netrc":               "machine github.com login u password x\n",
		"cache_socket":        "socket stand-in\n",
		"legacy_cache_socket": "socket stand-in\n",
		"gh_config_dir_hosts": "github.com:\n    oauth_token: x\n",
		"xdg_gh_hosts":        "github.com:\n    oauth_token: x\n",
	}
	for name, p := range f.Files {
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body[name]), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", f.Home)
	t.Setenv("GH_CONFIG_DIR", f.GHConfigDir)
	t.Setenv("XDG_CONFIG_HOME", f.XDGConfigHome)
	f.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + f.Home, "GH_CONFIG_DIR=" + f.GHConfigDir, "XDG_CONFIG_HOME=" + f.XDGConfigHome}
	for _, v := range vars {
		f.Env = append(f.Env, v+"=x")
	}
	return f
}

// PrefixOrSkip returns maskPrefix()'s prefix. When masking is unavailable the test is skipped
// with the reason, or fails when EFK_REQUIRE_MASK_TESTS=1 (hosts that must run these tests).
func PrefixOrSkip(t testing.TB, maskPrefix func() ([]string, error)) []string {
	t.Helper()
	p, err := maskPrefix()
	if err != nil {
		if os.Getenv("EFK_REQUIRE_MASK_TESTS") == "1" {
			t.Fatalf("EFK_REQUIRE_MASK_TESTS=1 but credential masking is unavailable: %v", err)
		}
		t.Skipf("credential masking unavailable on this host (EFK_REQUIRE_MASK_TESTS=1 makes this fail): %v", err)
	}
	return p
}

// Names are the probe's credential names, sorted.
func (f Fixture) Names() []string {
	var out []string
	for n := range f.Files {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

func shq(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

// Script is the probe: a `name=<bytes readable>` line per credential file, `run_user=<entries>`
// (or `run_user=absent`) for the runtime dir, and `env=<masked vars still set>,`.
func (f Fixture) Script() string {
	var b strings.Builder
	b.WriteString("n() { c=$(cat \"$2\" 2>/dev/null | wc -c); echo \"$1=$((c+0))\"; }\n")
	for _, name := range f.Names() {
		fmt.Fprintf(&b, "n %s %s\n", name, shq(f.Files[name]))
	}
	fmt.Fprintf(&b, "if [ -d %[1]s ]; then echo \"run_user=$(ls -A %[1]s 2>/dev/null | wc -l | tr -d ' ')\"; else echo run_user=absent; fi\n", shq(f.Runtime))
	b.WriteString("printf 'env='\n")
	fmt.Fprintf(&b, "for v in %s; do eval \"[ -n \\\"\\${$v+set}\\\" ]\" && printf '%%s,' \"$v\"; done\necho\n", strings.Join(f.Vars, " "))
	return b.String()
}

// Parse reads the probe's key=value lines out of output (other lines are ignored).
func Parse(output string) map[string]string {
	m := map[string]string{}
	for _, l := range strings.Split(output, "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(l), "="); ok && k != "" && !strings.ContainsAny(k, " /") {
			m[k] = v
		}
	}
	return m
}

// RuntimeExists reports whether the runtime dir exists on this host.
func (f Fixture) RuntimeExists() bool {
	st, err := os.Stat(f.Runtime)
	return err == nil && st.IsDir()
}

// AssertMasked fails unless the probe read 0 bytes of every credential, saw no masked variable
// and (when the runtime dir exists here) found it empty.
func (f Fixture) AssertMasked(t testing.TB, m map[string]string) {
	t.Helper()
	for _, n := range f.Names() {
		if m[n] != "0" {
			t.Errorf("masked: %s (%s) readable: %q bytes", n, f.Files[n], m[n])
		}
	}
	if f.RuntimeExists() && m["run_user"] != "0" {
		t.Errorf("masked: %s has %q entries", f.Runtime, m["run_user"])
	}
	if e, ok := m["env"]; !ok || e != "" {
		t.Errorf("masked: variables still set: %q (present %v)", e, ok)
	}
}

// AssertExposed fails unless the probe read every credential and saw every masked variable:
// the control run proving the fixture is readable without the mask.
func (f Fixture) AssertExposed(t testing.TB, m map[string]string) {
	t.Helper()
	for _, n := range f.Names() {
		if c, err := strconv.Atoi(m[n]); err != nil || c <= 0 {
			t.Errorf("unmasked: %s (%s) not readable: %q", n, f.Files[n], m[n])
		}
	}
	got := map[string]bool{}
	for _, v := range strings.Split(m["env"], ",") {
		got[v] = true
	}
	for _, v := range f.Vars {
		if !got[v] {
			t.Errorf("unmasked: %s not set in the probe (env=%q)", v, m["env"])
		}
	}
}

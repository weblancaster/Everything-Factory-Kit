package cli

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// testdata is resolved at init: the diagnostics tests chdir into a temp factory.
var testdata, _ = filepath.Abs("testdata")

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(testdata, name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// diagApplyCfg replaces and applies the diag factory's config (engineer role plus extra).
func diagApplyCfg(t *testing.T, extra string) {
	t.Helper()
	writeCfg(t, "roles:\n  engineer: {command: \"true\"}\n"+extra)
	if c, _, e := run(t, nil, "apply", "--confirm", token(t, "config")); c != 0 {
		t.Fatal(e)
	}
}

func diagRow(t *testing.T, id string) (DiagCheck, string) {
	t.Helper()
	_, r, out := diag(t)
	return row(t, r, id), out
}

func TestDiagnosticsSandboxMaskingOn(t *testing.T) {
	diagFactory(t)
	diagApplyCfg(t, maskOn)
	diagMaskPrefix = func(worker.MaskOpts) ([]string, error) {
		return []string{"/usr/bin/bwrap", "--die-with-parent", "--unshare-pid", "--bind", "/", "/", "--tmpfs", "/h/.ssh", "--tmpfs", "/run/user/1000",
			"--ro-bind", "/dev/null", "/h/.netrc", "--unsetenv", "SSH_AUTH_SOCK", "--"}, nil
	}
	if c := want(t, mustReport(t), "sandbox", diagOK); c.Detail != "masking 3 locations" {
		t.Fatalf("%+v", c)
	}
	for _, h := range []struct {
		name, all, regexp, want string
	}{
		{"store with --file", "store --file /srv/creds\n", "", "store"},
		{"store with --file=", "store --file=/srv/creds\n", "", "store"},
		{"cache with --socket", "cache --socket /srv/sock\n", "", "cache"},
		{"credential manager", "manager\n", "", "manager"},
		{"per-url helper", "", "credential.https://example.com.helper osxkeychain\n", "osxkeychain"},
		{"reset then uncovered", "\nmanager\n", "", "manager"},
		{"cache", "cache --timeout 3600\n", "", ""},
		{"store", "store\n", "", ""},
		{"gh", "!gh auth git-credential\n", "", ""},
		{"libsecret", "/usr/share/doc/git/contrib/credential/libsecret/git-credential-libsecret\n", "", ""},
		{"uncovered then reset", "manager\n\n", "", ""},
		// The live ms-a2 shape: gh's per-host reset then its helper.
		{"gh per host", "", "credential.https://github.com.helper \ncredential.https://github.com.helper !/usr/bin/gh auth git-credential\n" +
			"credential.https://gist.github.com.helper \ncredential.https://gist.github.com.helper !/usr/bin/gh auth git-credential\n", ""},
	} {
		diagGitConfig = func(args ...string) string {
			if slices.Contains(args, "--get-all") {
				return h.all
			}
			return h.regexp
		}
		c, _ := diagRow(t, "sandbox")
		switch {
		case h.want == "" && c.Status != diagOK:
			t.Errorf("%s: %+v", h.name, c)
		case h.want != "" && (c.Status != diagWarn || c.Detail != "credential helper not covered by masking: "+h.want || c.Fix == ""):
			t.Errorf("%s: %+v", h.name, c)
		}
	}
	diagGitConfig = func(...string) string { return "" }
	diagMaskPrefix = func(worker.MaskOpts) ([]string, error) {
		return nil, efkerr.New("SANDBOX_UNAVAILABLE", "the bwrap probe failed: exit status 1: bwrap: setting up uid map: Permission denied")
	}
	c, r, _ := diag(t)
	s := want(t, r, "sandbox", diagFail)
	if c != 1 || !strings.Contains(s.Detail, "setting up uid map: Permission denied") || s.Fix != efkerr.New("SANDBOX_UNAVAILABLE", "").Remediation {
		t.Fatalf("exit %d %+v", c, s)
	}
}

func TestDiagnosticsSandboxMaskingOff(t *testing.T) {
	diagFactory(t)
	home := os.Getenv("HOME")
	gh, xdg := t.TempDir(), t.TempDir()
	put := func(p, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// ssh's public files alone are not a credential.
	for _, n := range []string{"known_hosts", "known_hosts.old", "config", "authorized_keys", "id_ed25519.pub"} {
		put(filepath.Join(home, ".ssh", n), "public")
	}
	put(filepath.Join(home, ".git-credentials"), "") // empty: nothing stored
	c, out := diagRow(t, "sandbox")
	if c.Status != diagOK || !strings.HasPrefix(c.Detail, "sandbox.mask_credentials is off; checked 11 locations; none holds a credential (") {
		t.Fatalf("%+v", c)
	}
	for _, loc := range []string{"~/.ssh", "~/.config/gh", "~/.cache/git/credential", "~/.git-credential-cache", "~/.git-credentials",
		"~/.config/git/credentials", "~/.netrc", "SSH_AUTH_SOCK", "/keyring", "/gcr", "/gnupg"} {
		if !strings.Contains(c.Detail, loc) {
			t.Fatalf("checked list lacks %s: %s", loc, out)
		}
	}
	rt := diagRuntimeDir()
	file := func(p, body string) func() func() {
		return func() func() { put(p, body); return func() { _ = os.Remove(p) } }
	}
	sock := func(p string) func() func() {
		return func() func() { listen(t, p); return func() { _ = os.Remove(p) } }
	}
	for _, tc := range []struct {
		name string
		make func() func() // creates one credential; returns its removal
		hit  string
	}{
		{"ssh key not named id_*", file(filepath.Join(home, ".ssh", "deploy_key"), "s3cret-sentinel"), "~/.ssh/deploy_key"},
		{"ssh key in a subdir", file(filepath.Join(home, ".ssh", "keys", "work"), "s3cret-sentinel"), "~/.ssh/keys/work"},
		{"gh hosts", file(filepath.Join(home, ".config", "gh", "hosts.yml"), "oauth_token: s3cret-sentinel"), "~/.config/gh/hosts.yml"},
		{"GH_CONFIG_DIR", func() func() {
			t.Setenv("GH_CONFIG_DIR", gh)
			put(filepath.Join(gh, "hosts.yml"), "s3cret-sentinel")
			return func() { unsetEnv(t, "GH_CONFIG_DIR") }
		}, filepath.Join(gh, "hosts.yml")},
		{"XDG_CONFIG_HOME gh", func() func() {
			t.Setenv("XDG_CONFIG_HOME", xdg)
			put(filepath.Join(xdg, "gh", "hosts.yml"), "s3cret-sentinel")
			return func() { unsetEnv(t, "XDG_CONFIG_HOME") }
		}, filepath.Join(xdg, "gh", "hosts.yml")},
		{"credential-cache socket", sock(filepath.Join(home, ".cache", "git", "credential", "socket")), "~/.cache/git/credential/socket"},
		{"legacy credential-cache", file(filepath.Join(home, ".git-credential-cache", "socket"), "x"), "~/.git-credential-cache/socket"},
		{"git-credentials", file(filepath.Join(home, ".git-credentials"), "https://u:s3cret-sentinel@github.com"), "~/.git-credentials"},
		{"xdg git credentials", file(filepath.Join(home, ".config", "git", "credentials"), "https://u:s3cret-sentinel@x"), "~/.config/git/credentials"},
		{"netrc", file(filepath.Join(home, ".netrc"), "password s3cret-sentinel"), "~/.netrc"},
		{"SSH_AUTH_SOCK", func() func() {
			t.Setenv("SSH_AUTH_SOCK", "/tmp/agent.s3cret-sentinel")
			return func() { unsetEnv(t, "SSH_AUTH_SOCK") }
		}, "SSH_AUTH_SOCK (agent socket)"},
		{"keyring socket", sock(filepath.Join(rt, "keyring", "ssh")), filepath.Join(rt, "keyring", "ssh") + " (socket)"},
		{"gcr agent socket", sock(filepath.Join(rt, "gcr", "ssh")), filepath.Join(rt, "gcr", "ssh") + " (socket)"},
		{"gnupg agent socket", sock(filepath.Join(rt, "gnupg", "S.gpg-agent.ssh")), filepath.Join(rt, "gnupg", "S.gpg-agent.ssh") + " (socket)"},
	} {
		undo := tc.make()
		c, out := diagRow(t, "sandbox")
		if c.Status != diagWarn || !strings.Contains(c.Detail, "workers and gates can read credentials at: "+tc.hit) || c.Fix != "set sandbox.mask_credentials: true (Linux or macOS) and run efk apply" {
			t.Fatalf("%s: %+v", tc.name, c)
		}
		if strings.Contains(out, "s3cret-sentinel") {
			t.Fatalf("%s: a credential or env value was printed: %s", tc.name, out)
		}
		undo()
		if c, _ := diagRow(t, "sandbox"); c.Status != diagOK {
			t.Fatalf("%s: not clean after removal: %+v", tc.name, c)
		}
	}
	// A plain file in a runtime agent dir is not a socket: no hit.
	put(filepath.Join(rt, "keyring", "control"), "x")
	if c, _ := diagRow(t, "sandbox"); c.Status != diagOK {
		t.Fatalf("%+v", c)
	}
}

// listen creates a unix socket at p. It binds a relative name from p's dir: scratch temp paths
// are longer than a socket address allows.
func listen(t *testing.T, p string) {
	t.Helper()
	dir, name := filepath.Split(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("unix", name)
	if cerr := os.Chdir(wd); cerr != nil {
		t.Fatal(cerr)
	}
	if err != nil {
		t.Fatal(err)
	}
	l.(*net.UnixListener).SetUnlinkOnClose(false)
	t.Cleanup(func() { _ = l.Close() })
}

type ghReply struct {
	out    []byte
	stderr string
	err    error
}

// stubGHAPI answers gh api paths from replies and records every call; an unknown path fails.
func stubGHAPI(t *testing.T, replies map[string]ghReply) *[]string {
	t.Helper()
	var calls []string
	diagGHAPI = func(path string) ([]byte, string, error) {
		calls = append(calls, path)
		r, ok := replies[path]
		if !ok {
			t.Errorf("unexpected gh api %s", path)
			return nil, "gh: Not Found (HTTP 404)", errors.New("exit status 1")
		}
		return r.out, r.stderr, r.err
	}
	return &calls
}

const (
	efkRepo     = "repos/weblancaster/Everything-Factory-Kit"
	efkRules    = efkRepo + "/rules/branches/main"
	efkRuleset  = efkRepo + "/rulesets/27965316"
	efkClassic  = efkRepo + "/branches/main/protection"
	efkSDLC     = "sdlc:\n  repos: [weblancaster/Everything-Factory-Kit]\n"
	classicWith = `{"url":"https://api.github.com/repos/o/r/branches/main/protection",` +
		`"required_pull_request_reviews":{"dismiss_stale_reviews":false,"require_code_owner_reviews":false,"required_approving_review_count":1},` +
		`"enforce_admins":{"url":"https://api.github.com/repos/o/r/branches/main/protection/enforce_admins","enabled":%s}}`
)

func TestDiagnosticsBaseBranch(t *testing.T) {
	diagFactory(t)
	exit1 := errors.New("exit status 1")
	notProtected := ghReply{fixture(t, "classic-protection-main.json"), string(fixture(t, "classic-protection-main.err")), exit1}
	ruleset := func(bypass string) ghReply {
		return ghReply{out: []byte(strings.Replace(string(fixture(t, "ruleset-27965316.json")), `"current_user_can_bypass":"never"`, `"current_user_can_bypass":"`+bypass+`"`, 1))}
	}
	if c, _ := diagRow(t, "base_branch"); c.Status != diagOK || c.Detail != "no sdlc repo" {
		t.Fatalf("no repo: %+v", c)
	}
	diagApplyCfg(t, efkSDLC)
	for _, tc := range []struct {
		name    string
		replies map[string]ghReply
		status  string
		detail  string
		calls   []string
	}{
		{"live ruleset 27965316", map[string]ghReply{efkRules: {out: fixture(t, "rules-branches-main.json")}, efkRuleset: {out: fixture(t, "ruleset-27965316.json")}},
			diagOK, "weblancaster/Everything-Factory-Kit main: ruleset 27965316 requires a pull request and this account cannot bypass it", []string{efkRules, efkRuleset}},
		{"no ruleset, classic not protected", map[string]ghReply{efkRules: {out: []byte("[]")}, efkClassic: notProtected},
			diagWarn, "weblancaster/Everything-Factory-Kit main: no pull_request rule", []string{efkRules, efkClassic}},
		{"rules without pull_request", map[string]ghReply{efkRules: {out: []byte(`[{"type":"deletion","ruleset_id":1},{"type":"non_fast_forward","ruleset_id":1}]`)}, efkClassic: notProtected},
			diagWarn, "no pull_request rule", []string{efkRules, efkClassic}},
		{"ruleset bypass always", map[string]ghReply{efkRules: {out: fixture(t, "rules-branches-main.json")}, efkRuleset: ruleset("always"), efkClassic: notProtected},
			diagWarn, "ruleset 27965316 can be bypassed by this account (always)", []string{efkRules, efkRuleset, efkClassic}},
		{"ruleset bypass pull_requests_only", map[string]ghReply{efkRules: {out: fixture(t, "rules-branches-main.json")}, efkRuleset: ruleset("pull_requests_only"), efkClassic: notProtected},
			diagWarn, "ruleset 27965316 can be bypassed by this account (pull_requests_only)", []string{efkRules, efkRuleset, efkClassic}},
		{"classic without pull request reviews", map[string]ghReply{efkRules: {out: []byte("[]")}, efkClassic: {out: []byte(`{"required_status_checks":{"strict":true,"contexts":["ci"]},"enforce_admins":{"enabled":true}}`)}},
			diagWarn, "classic protection does not require pull requests", []string{efkRules, efkClassic}},
		{"classic exempts admins", map[string]ghReply{efkRules: {out: []byte("[]")}, efkClassic: {out: []byte(strings.Replace(classicWith, "%s", "false", 1))}},
			diagWarn, "classic protection exempts admins", []string{efkRules, efkClassic}},
		{"classic requires pull requests for admins", map[string]ghReply{efkRules: {out: []byte("[]")}, efkClassic: {out: []byte(strings.Replace(classicWith, "%s", "true", 1))}},
			diagOK, "classic protection requires pull requests, admins included", []string{efkRules, efkClassic}},
		{"rules API error", map[string]ghReply{efkRules: {stderr: "gh: Bad credentials (HTTP 401)\n", err: exit1}},
			diagWarn, "could not check: gh: Bad credentials (HTTP 401)", []string{efkRules}},
		{"ruleset API error", map[string]ghReply{efkRules: {out: fixture(t, "rules-branches-main.json")}, efkRuleset: {stderr: "gh: Not Found (HTTP 404)\n", err: exit1}},
			diagWarn, "could not check: gh: Not Found (HTTP 404)", []string{efkRules, efkRuleset}},
		{"classic API error", map[string]ghReply{efkRules: {out: []byte("[]")}, efkClassic: {out: []byte(`{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature."}`), stderr: "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)\n", err: exit1}},
			diagWarn, "could not check: gh: Upgrade to GitHub Pro", []string{efkRules, efkClassic}},
		{"gh missing", map[string]ghReply{efkRules: {err: errors.New(`exec: "gh": executable file not found in $PATH`)}},
			diagWarn, `could not check: exec: "gh": executable file not found`, []string{efkRules}},
		{"unexpected body", map[string]ghReply{efkRules: {out: []byte(`{"message":"weird"}`)}},
			diagWarn, "could not check: unexpected response from rules/branches", []string{efkRules}},
	} {
		calls := stubGHAPI(t, tc.replies)
		c, out := diagRow(t, "base_branch")
		if c.Status != tc.status || !strings.Contains(c.Detail, tc.detail) || !slices.Equal(*calls, tc.calls) || (c.Status != diagOK && c.Fix == "") {
			t.Errorf("%s: %+v calls %q", tc.name, c, *calls)
		}
		if strings.Contains(out, "oauth") || strings.Contains(out, "gho_") {
			t.Errorf("%s: token-like output: %s", tc.name, out)
		}
	}
	// Owner, name and every branch segment are path-escaped; every base branch is checked.
	diagApplyCfg(t, "sdlc:\n  repos: [o-x/r.y]\n  base_branches: [main, \"release/v 1\"]\n")
	calls := stubGHAPI(t, map[string]ghReply{
		"repos/o-x/r.y/rules/branches/main":          {out: []byte("[]")},
		"repos/o-x/r.y/branches/main/protection":     {out: []byte(strings.Replace(classicWith, "%s", "true", 1))},
		"repos/o-x/r.y/rules/branches/release/v%201": {out: []byte("[]")},
		"repos/o-x/r.y/branches/release/v%201/protection": {out: fixture(t, "classic-protection-main.json"),
			stderr: string(fixture(t, "classic-protection-main.err")), err: exit1},
	})
	c, _ := diagRow(t, "base_branch")
	if c.Status != diagWarn || c.Detail != "o-x/r.y release/v 1: no pull_request rule" || len(*calls) != 4 {
		t.Fatalf("%+v %q", c, *calls)
	}
}

// The masking-off scan never reports a location as clean when it could not cover it: a deeply
// nested key is found, an unreadable directory or an over-limit location makes the row warn.
func TestDiagnosticsSandboxScanNeverFailsOpen(t *testing.T) {
	diagFactory(t)
	home := os.Getenv("HOME")
	ssh := filepath.Join(home, ".ssh")
	deep := filepath.Join(ssh, "a", "b", "c", "d", "e", "f")
	if err := os.MkdirAll(deep, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deep, "key"), []byte("s3cret-sentinel"), 0o600); err != nil {
		t.Fatal(err)
	}
	c, out := diagRow(t, "sandbox")
	if c.Status != diagWarn || !strings.Contains(c.Detail, "~/.ssh/a/b/c/d/e/f/key") {
		t.Fatalf("deep key not reported: %+v\n%s", c, out)
	}
	if strings.Contains(out, "s3cret-sentinel") {
		t.Fatalf("diagnostics printed a credential's contents: %s", out)
	}
	if err := os.RemoveAll(filepath.Join(ssh, "a")); err != nil {
		t.Fatal(err)
	}

	if os.Geteuid() != 0 { // root reads through mode 000
		locked := filepath.Join(ssh, "locked")
		if err := os.MkdirAll(locked, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(locked, 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })
		c, out = diagRow(t, "sandbox")
		if c.Status != diagWarn || !strings.Contains(c.Detail, "could not check every location fully") || !strings.Contains(c.Detail, "~/.ssh") {
			t.Fatalf("unreadable dir reported as clean: %+v\n%s", c, out)
		}
		_ = os.Chmod(locked, 0o700)
		if err := os.RemoveAll(locked); err != nil {
			t.Fatal(err)
		}
	}

	many := filepath.Join(home, ".config", "gh")
	if err := os.MkdirAll(many, 0o700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i <= credentialEntryLimit; i++ { // public files only: no hit, but too many to cover
		if err := os.WriteFile(filepath.Join(many, fmt.Sprintf("k%05d.pub", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	c, out = diagRow(t, "sandbox")
	if c.Status != diagWarn || !strings.Contains(c.Detail, fmt.Sprintf("more than %d entries", credentialEntryLimit)) {
		t.Fatalf("over-limit location reported as clean: %+v\n%s", c, out)
	}
}

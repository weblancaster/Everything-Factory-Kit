package config

import (
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
)

var strict = Options{RefuseReservedEnv: true}

const reservedSrc = "roles:\n  e: {env_allow: [PATH, ld_preload, GH_TOKEN, NODE_OPTIONS, GIT_CONFIG_KEY_0]}\n  f: {env_allow: [EFK_RUN_ID, BASH_ENV, ENV, _java_options]}\n"

// Strict validation refuses every reserved name in a role's env_allow with ENV_ALLOW_RESERVED,
// each named with its reason in one message; matching ignores case; look-alikes pass (AC-W7-1, -2).
func TestEnvAllowReserved(t *testing.T) {
	_, err := Parse("efk.yaml", []byte(reservedSrc), strict)
	c, msg := code(t, err)
	if c != "ENV_ALLOW_RESERVED" {
		t.Fatalf("code %s: %s", c, msg)
	}
	for _, want := range []string{
		"efk.yaml:2 roles.e.env_allow: ld_preload is reserved (LD_*: ",
		"roles.e.env_allow: GH_TOKEN is reserved (GH_*: ",
		"roles.e.env_allow: NODE_OPTIONS is reserved (NODE_OPTIONS: ",
		"roles.e.env_allow: GIT_CONFIG_KEY_0 is reserved (GIT_CONFIG_KEY_*: ",
		"efk.yaml:3 roles.f.env_allow: EFK_RUN_ID is reserved (EFK_*: ",
		"roles.f.env_allow: BASH_ENV is reserved (BASH_ENV: ",
		"roles.f.env_allow: ENV is reserved (ENV: ",
		"roles.f.env_allow: _java_options is reserved (_JAVA_OPTIONS: ",
	} {
		if !strings.Contains(msg, want) {
			t.Errorf("message lacks %q:\n%s", want, msg)
		}
	}
	if n := strings.Count(msg, " is reserved ("); n != 8 {
		t.Errorf("%d reserved problems, want 8:\n%s", n, msg)
	}
	ok := "roles:\n  e: {env_allow: [PATH, HOME, LDFLAGS, ENVIRONMENT, NODE_PATH, PYTHONPATH, ZDOTDIR, GITHUB_ACTIONS, SSH_AUTH_SOCK, SSH_ASKPASS, GIT_AUTHOR_NAME, GIT_CONFIG_NOSYSTEM]}\n"
	if _, err := Parse("efk.yaml", []byte(ok), strict); err != nil {
		t.Fatalf("look-alike names must pass: %v", err)
	}
}

// Tolerant loading (no RefuseReservedEnv) accepts the same file, and ReservedEnvAllowed lists
// each reserved entry for the warning (AC-W7-4).
func TestEnvAllowReservedTolerant(t *testing.T) {
	c, err := Parse("efk.yaml", []byte(reservedSrc), Options{})
	if err != nil {
		t.Fatalf("tolerant load must pass: %v", err)
	}
	got := ReservedEnvAllowed(c)
	want := []string{"roles.e.env_allow: ld_preload", "roles.e.env_allow: GH_TOKEN", "roles.e.env_allow: NODE_OPTIONS", "roles.e.env_allow: GIT_CONFIG_KEY_0",
		"roles.f.env_allow: EFK_RUN_ID", "roles.f.env_allow: BASH_ENV", "roles.f.env_allow: ENV", "roles.f.env_allow: _java_options"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q\nwant %q", got, want)
	}
}

// Strict: a reserved name that is also an effect secret is reported once, as reserved (AC-W7-3).
// Tolerant: the effect-secret refusal is unchanged.
func TestEnvAllowReservedBeatsSecret(t *testing.T) {
	src := []byte("effects:\n  gh.pr_create: {enabled: true}\nroles:\n  e: {env_allow: [GH_TOKEN]}\n")
	kinds := map[string][]string{"gh.pr_create": {"GH_TOKEN"}}
	_, err := Parse("efk.yaml", src, Options{Kinds: kinds, RefuseReservedEnv: true})
	c, msg := code(t, err)
	if c != "ENV_ALLOW_RESERVED" || strings.Contains(msg, "secret of effect") {
		t.Fatalf("strict: %s: %s", c, msg)
	}
	_, err = Parse("efk.yaml", src, Options{Kinds: kinds})
	if c, msg := code(t, err); c != "EFFECT_SECRET_IN_WORKER_ENV" {
		t.Fatalf("tolerant: %s: %s", c, msg)
	}
}

// docs/reference.md's Worker environment section names every ReservedEnv entry (AC-W7-7).
func TestReservedEnvDocumented(t *testing.T) {
	b, err := os.ReadFile("../../docs/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	_, sec, ok := strings.Cut(string(b), "\n## Worker environment\n")
	if !ok {
		t.Fatal("docs/reference.md lacks a ## Worker environment section")
	}
	sec, _, _ = strings.Cut(sec, "\n## ")
	for _, r := range ReservedEnv {
		label := r.Name
		if strings.HasSuffix(label, "_") {
			label += "*"
		}
		if !strings.Contains(sec, "`"+label+"`") {
			t.Errorf("Worker environment section lacks `%s`", label)
		}
	}
}

// ReservedEnv is a security boundary, so its exact entries are pinned here: deleting one (DYLD_,
// GIT_CONFIG_VALUE_, ...), adding one or turning a prefix into an exact name fails this test.
// TestReservedEnvDocumented walks the table itself, so it cannot notice a deleted entry. Order is
// not pinned: no two entries match the same name, so it never changes which one matches.
func TestReservedEnvTableEntries(t *testing.T) {
	prefixes := []string{"EFK_", "GH_", "LD_", "DYLD_", "BASH_FUNC_", "GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"}
	exact := []string{
		"GITHUB_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GCONV_PATH", "NODE_OPTIONS", "BASH_ENV", "ENV",
		"JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "PERL5OPT", "RUBYOPT", "PYTHONSTARTUP",
		"GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS",
		"GIT_CONFIG_PARAMETERS", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT",
	}
	want := append(slices.Clone(prefixes), exact...)
	var got []string
	for _, r := range ReservedEnv {
		got = append(got, r.Name)
		if strings.TrimSpace(r.Reason) == "" {
			t.Errorf("entry %s has no reason", r.Name)
		}
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		var missing, extra []string
		for _, n := range want {
			if !slices.Contains(got, n) {
				missing = append(missing, n)
			}
		}
		for _, n := range got {
			if !slices.Contains(want, n) {
				extra = append(extra, n)
			}
		}
		t.Fatalf("ReservedEnv has %d entries, want %d\nmissing: %q\nextra: %q\n(a deliberate change edits this list and the table in docs/reference.md#worker-environment together)", len(got), len(want), missing, extra)
	}
	// Each entry keeps its kind and matches in any letter case: a prefix matches a longer name, an
	// exact name does not.
	for _, p := range prefixes {
		for _, v := range []string{p + "X", strings.ToLower(p) + "x"} {
			if !strings.HasPrefix(ReservedEnvReason(v), p+"*: ") {
				t.Errorf("%s must match the %s* entry, got %q", v, p, ReservedEnvReason(v))
			}
		}
	}
	for _, n := range exact {
		for _, v := range []string{n, strings.ToLower(n)} {
			if !strings.HasPrefix(ReservedEnvReason(v), n+": ") {
				t.Errorf("%s must match the %s entry, got %q", v, n, ReservedEnvReason(v))
			}
		}
		if ReservedEnvReason(n+"X") != "" {
			t.Errorf("%sX must not be reserved: %s is an exact entry", n, n)
		}
	}
}

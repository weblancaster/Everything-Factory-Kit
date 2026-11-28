package config

import (
	"sort"
	"strings"
)

// ReservedEnv is the one table of environment names a role may never list in
// roles.<id>.env_allow. An entry ending in "_" is a prefix; every other entry is an exact name.
// Matching upper-cases the allowlisted name first, on every OS: Windows env names are
// case-insensitive, and no tool on Linux or macOS needs a lower-case spelling of these.
// It is defence in depth against an accidental or hostile allowlist entry, not complete
// isolation: a worker still runs as the user. Strict validation refuses these names
// (ENV_ALLOW_RESERVED); worker.Env drops them at every spawn.
var ReservedEnv = []struct{ Name, Reason string }{
	{"EFK_", "EFK sets its own EFK_* variables for each run (run id, worker token, paths); an inherited value would pose as another run"},
	{"GH_", "GitHub CLI login and host settings belong to EFK's effects; a worker never reaches GitHub as you"},
	{"GITHUB_TOKEN", "a GitHub token; pushing and merging are EFK effects, never a worker's"},
	{"GITHUB_ENTERPRISE_TOKEN", "a GitHub Enterprise token; pushing and merging are EFK effects, never a worker's"},
	{"LD_", "makes the Linux dynamic loader inject or redirect libraries in every program the worker starts"},
	{"DYLD_", "makes the macOS dynamic loader inject or redirect libraries in every program the worker starts"},
	{"GCONV_PATH", "makes glibc's iconv load conversion modules (shared libraries) from a chosen directory"},
	{"NODE_OPTIONS", "makes every Node.js process (most harness CLIs) preload code with --require or --import"},
	{"BASH_ENV", "names a script every non-interactive bash runs before its command"},
	{"BASH_FUNC_", "exported bash functions replace commands in every bash the worker starts"},
	{"ENV", "names a script sh, dash, ksh and bash in POSIX mode run when an interactive shell starts"},
	{"JAVA_TOOL_OPTIONS", "makes every JVM load agents (-javaagent) and options before main"},
	{"_JAVA_OPTIONS", "makes every HotSpot JVM load agents (-javaagent) and options before main"},
	{"JDK_JAVA_OPTIONS", "makes the java launcher (JDK 9+) add agents (-javaagent) and options to every run"},
	{"PERL5OPT", "makes every perl run load modules (-M), including perl scripts git runs"},
	{"RUBYOPT", "makes every ruby run require code (-r)"},
	{"PYTHONSTARTUP", "names a script every interactive Python session runs first"},
	{"GIT_SSH", "names the program git runs instead of ssh for every remote"},
	{"GIT_SSH_COMMAND", "a shell command git runs instead of ssh for every remote"},
	{"GIT_EXEC_PATH", "makes git run its subcommands (git-*) from a chosen directory"},
	{"GIT_EXTERNAL_DIFF", "a program git runs for every diff"},
	{"GIT_ASKPASS", "a program git runs to ask for a username or password; it can hand your credentials to the worker"},
	{"GIT_CONFIG_PARAMETERS", "injects git config (core.hooksPath, core.fsmonitor, credential.helper) into every git run"},
	{"GIT_CONFIG_GLOBAL", "replaces your global git config file, which can set hooks, helpers and commands"},
	{"GIT_CONFIG_SYSTEM", "replaces the system git config file, which can set hooks, helpers and commands"},
	{"GIT_CONFIG_COUNT", "turns on GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n>, git config injected into every git run"},
	{"GIT_CONFIG_KEY_", "a git config key injected into every git run (with GIT_CONFIG_COUNT)"},
	{"GIT_CONFIG_VALUE_", "a git config value injected into every git run (with GIT_CONFIG_COUNT)"},
}

// ReservedEnvReason returns why name may not be allowlisted, led by the entry it matched
// ("LD_*: makes the Linux dynamic loader …"), or "" when it may.
func ReservedEnvReason(name string) string {
	n := strings.ToUpper(name)
	for _, r := range ReservedEnv {
		if strings.HasSuffix(r.Name, "_") && strings.HasPrefix(n, r.Name) {
			return r.Name + "*: " + r.Reason
		}
		if n == r.Name {
			return r.Name + ": " + r.Reason
		}
	}
	return ""
}

// ReservedEnvAllowed lists every reserved name c's roles allowlist, as
// "roles.<id>.env_allow: <name as written>", roles in id order. A tolerant load (an applied
// factory) uses it to warn instead of refusing.
func ReservedEnvAllowed(c *Config) []string {
	ids := make([]string, 0, len(c.Roles))
	for id := range c.Roles {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var out []string
	for _, id := range ids {
		for _, n := range c.Roles[id].EnvAllow {
			if ReservedEnvReason(n) != "" {
				out = append(out, "roles."+id+".env_allow: "+n)
			}
		}
	}
	return out
}

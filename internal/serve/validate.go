//go:build !windows

package serve

import (
	"path/filepath"
	"slices"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// RunRequest is the body of POST /v1/run: one efk invocation the desktop app built.
type RunRequest struct {
	Argv  []string `json:"argv"`
	Cwd   string   `json:"cwd,omitempty"`
	Stdin *string  `json:"stdin,omitempty"`
}

// MaxStdin matches the app's MAX_ROUTINE_BYTES.
const MaxStdin = 64 << 10

// subverbs: verbs the app runs. An empty list allows any following args; otherwise argv[2] must be listed.
var subverbs = map[string][]string{
	"daemon":      {"status", "install", "uninstall"},
	"plan":        {"show", "approve", "reject", "revise"},
	"config":      {"diff", "show", "schema", "check", "set"},
	"killswitch":  {"on", "off"},
	"task":        {"show", "auto-approve", "log"},
	"routine":     {"list", "show", "preview", "add", "edit", "approve", "resume", "pause"},
	"overview":    {},
	"pending":     {},
	"apply":       {},
	"approve":     {},
	"unblock":     {},
	"requeue":     {},
	"cancel":      {},
	"release":     {},
	"diagnostics": {},
	"ask":         {},
}

var refusedFlags = []string{"config", "set", "quote"}

// stdinFlags may only take "-" (read stdin); the server never opens a file by path.
var stdinFlags = []string{"file", "yaml"}

func reject(msg string) (RunRequest, error) {
	return RunRequest{}, efkerr.New("REMOTE_ARGV_REJECTED", msg)
}

// flagName is the name of a flag argument ("--dir=x" -> "dir", true) or "" for a non-flag.
func flagName(a string) (name string, inline bool) {
	if len(a) < 2 || a[0] != '-' {
		return "", false
	}
	n := strings.TrimPrefix(strings.TrimPrefix(a, "-"), "-")
	if i := strings.IndexByte(n, '='); i >= 0 {
		return n[:i], true
	}
	return n, false
}

// Validate applies the server's coarse rules and returns the request to run (--dir normalised).
func Validate(req RunRequest, efkBin string, roots []string) (RunRequest, error) {
	if len(req.Argv) < 2 || req.Argv[0] != efkBin {
		return reject("argv[0] must be this server's efk (" + efkBin + ")")
	}
	for _, a := range req.Argv {
		if strings.ContainsRune(a, 0) {
			return reject("argv contains a NUL byte")
		}
	}
	if req.Stdin != nil && len(*req.Stdin) > MaxStdin {
		return reject("stdin is larger than 64 KB")
	}
	verb, rest := req.Argv[1], req.Argv[2:]
	if verb == "factories" {
		ok := (len(rest) == 1 && rest[0] == "--json") || (len(rest) == 2 && rest[0] == "reassign-port" && !strings.HasPrefix(rest[1], "-"))
		if !ok || req.Cwd != "" || req.Stdin != nil {
			return reject("only `factories --json` and `factories reassign-port <id>` are allowed")
		}
		return req, nil
	}
	subs, ok := subverbs[verb]
	if !ok {
		return reject("verb not allowed: " + verb)
	}
	if len(subs) > 0 && (len(rest) == 0 || !slices.Contains(subs, rest[0])) {
		return reject("subcommand not allowed for " + verb)
	}
	if req.Cwd == "" || !slices.Contains(roots, req.Cwd) {
		return reject("cwd is not a registered factory root")
	}
	if verb == "routine" && rest[0] == "add" && (len(rest) < 2 || rest[1] != "-") {
		return reject("routine add reads its file from stdin only (-)")
	}
	if verb == "routine" && rest[0] == "edit" && (len(rest) < 3 || strings.HasPrefix(rest[1], "-") || rest[2] != "-") {
		return reject("routine edit reads its file from stdin only (-)")
	}
	out := req
	out.Argv = slices.Clone(req.Argv)
	want := filepath.Join(req.Cwd, ".factory")
	end := len(out.Argv)
	for i := 2; i < len(out.Argv); i++ {
		if out.Argv[i] != "--" {
			continue
		}
		// Go's flag gives a value flag the next arg even when it is "--", so "--" is only safe
		// where build_action puts it: config set, right after the --dir pair, followed by k/v pairs.
		// The exact shape build_action emits: config set --expect-sha <64hex> [--dry-run] --dir <dir> -- k v [k v ...]
		pairs := out.Argv[i+1:]
		head := out.Argv[2:i]
		okHead := len(head) >= 5 && head[0] == "set" && head[1] == "--expect-sha" && len(head[2]) == 64 &&
			head[len(head)-2] == "--dir" && (len(head) == 5 || (len(head) == 6 && head[3] == "--dry-run"))
		if verb != "config" || !okHead || len(pairs) < 2 || len(pairs)%2 != 0 {
			return reject("-- is only allowed in config set --expect-sha <sha> [--dry-run] --dir <dir> -- <key> <value>...")
		}
		for _, kv := range pairs {
			// Rust already refuses keys and values starting with - (valid_config_key/valid_config_value, lib.rs:315-327).
			if strings.HasPrefix(kv, "-") {
				return reject("config set keys and values must not start with -")
			}
		}
		end = i
		break
	}
	for i := 2; i < end; i++ {
		a := out.Argv[i]
		name, inline := flagName(a)
		switch {
		case name == "":
			continue
		case slices.Contains(refusedFlags, name):
			return reject("flag not allowed: " + a)
		case name == "dir" || name == "efk-bin" || slices.Contains(stdinFlags, name):
			if inline || i+1 >= end {
				return reject("--" + name + " needs a separate value")
			}
			v := out.Argv[i+1]
			switch {
			case name == "dir":
				if v != want && v != req.Cwd+`\.factory` {
					return reject("--dir must be <cwd>/.factory")
				}
				out.Argv[i+1] = want
			case name == "efk-bin":
				if v != efkBin {
					return reject("--efk-bin must be this server's efk")
				}
			default:
				if v != "-" {
					return reject("--" + name + " reads stdin only (-)")
				}
			}
			i++
		}
	}
	return out, nil
}

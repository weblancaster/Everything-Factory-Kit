package harness

import (
	"encoding/json"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// unverified refuses a setting whose CLI flag nobody has checked against the real binary's
// --help (review #298-7); guessing a flag would fail every run of that harness.
func unverified(id, setting, v string) error {
	if v == "" {
		return nil
	}
	return efkerr.New("HARNESS_FLAG_UNVERIFIED", id+": no verified flag for "+setting+"; leave roles.<id>."+setting+" unset")
}

// claude-code: `claude -p <prompt> --dangerously-skip-permissions` (adapters/claude-code.yaml).
// Stdin is /dev/null, so without the bypass a permission prompt would hang to the wall clock.
type claude struct{}

func (claude) ID() string { return "claude-code" }
func (claude) KnownModel(m string) bool {
	m = stripProvider(m, "anthropic")
	return hasPrefix(m, "claude-") || m == "opus" || m == "sonnet" || m == "haiku"
}
func (claude) Detect(g func(string) string) []string {
	if g("CLAUDECODE") == "1" {
		return []string{"CLAUDECODE=1"}
	}
	return nil
}
func (claude) Build(i Invocation) (Spawn, error) {
	a := []string{"claude", "-p", prompt(i), "--dangerously-skip-permissions"}
	a = opt(a, "--model", stripProvider(i.Model, "anthropic"))
	if err := unverified("claude-code", "effort", i.Effort); err != nil {
		return Spawn{}, err
	}
	sp := Spawn{Argv: a}
	if len(i.MCP) > 0 {
		p := filepath.Join(i.RunDir, "mcp.json")
		sp.Argv = append(sp.Argv, "--mcp-config", p, "--strict-mcp-config")
		sp.Files = map[string][]byte{p: mcpJSON(i.MCP)}
	}
	return sp, nil
}

// codex: `codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check <prompt>`.
type codex struct{}

func (codex) ID() string { return "codex" }
func (codex) KnownModel(m string) bool {
	m = stripProvider(m, "openai")
	if hasPrefix(m, "gpt-", "codex-") {
		return true
	}
	return len(m) > 1 && m[0] == 'o' && m[1] >= '0' && m[1] <= '9'
}
func (codex) Detect(func(string) string) []string { return nil }
func (codex) Build(i Invocation) (Spawn, error) {
	a := []string{"codex", "exec", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"}
	a = opt(a, "--model", stripProvider(i.Model, "openai"))
	if i.Effort != "" {
		a = append(a, "-c", "model_reasoning_effort="+strconv.Quote(i.Effort))
	}
	srv := append([]MCPServer(nil), i.MCP...)
	sort.Slice(srv, func(x, y int) bool { return srv[x].Name < srv[y].Name })
	for _, s := range srv {
		k := "mcp_servers." + s.Name
		args, _ := json.Marshal(s.Args)
		if s.Args == nil {
			args = []byte("[]")
		}
		a = append(a, "-c", k+".command="+strconv.Quote(s.Command), "-c", k+".args="+string(args))
		if len(s.Env) > 0 {
			// -c values are visible in `ps`; secrets never go on argv.
			return Spawn{}, efkerr.New("HARNESS_MCP_UNSUPPORTED", "codex: MCP server "+s.Name+" has env values; codex only takes them on argv, which leaks them")
		}
	}
	return Spawn{Argv: append(a, prompt(i))}, nil
}

// pi: `pi -p --mode json --no-session @<capsule> <prompt>` (adapters/pi.yaml). Pi routes to many
// providers, so a model must be "provider/id". MCP: pi reads <workspace>/.pi/mcp.json.
type pi struct{}

func (pi) ID() string { return "pi" }
func (pi) KnownModel(m string) bool {
	p, id, ok := strings.Cut(m, "/")
	return ok && p != "" && id != ""
}
func (pi) Detect(g func(string) string) []string {
	var s []string
	if trimmed(g, "PI_MODEL") != "" {
		s = append(s, "PI_MODEL")
	}
	if strings.ToLower(trimmed(g, "PI_CODING_AGENT")) == "true" {
		s = append(s, "PI_CODING_AGENT=true")
	}
	if strings.ToLower(trimmed(g, "AI_AGENT")) == "pi" {
		s = append(s, "AI_AGENT=pi")
	}
	return s
}
func (pi) Build(i Invocation) (Spawn, error) {
	a := []string{"pi", "-p", "--mode", "json", "--no-session"}
	a = opt(a, "--model", i.Model)
	a = opt(a, "--thinking", i.Effort)
	a = append(a, "@"+i.CapsulePath, "Follow the attached capsule exactly ("+i.CapsulePath+"). Write result.json where it says, then stop.")
	if len(i.MCP) > 0 {
		// pi reads MCP only from <workspace>/.pi/mcp.json: inside the repo, readable by the worker
		// and committable. Refused until pi has a config-path flag.
		return Spawn{}, efkerr.New("HARNESS_MCP_UNSUPPORTED", "pi reads MCP config only from the workspace; refused")
	}
	return Spawn{Argv: a, NDJSON: true}, nil
}

// hermes: `hermes -z <prompt>` (adapters/hermes.yaml); -m and --reasoning apply to -z.
type hermes struct{}

func (hermes) ID() string { return "hermes" }
func (hermes) KnownModel(m string) bool {
	p, id, ok := strings.Cut(m, "/")
	return ok && p != "" && id != ""
}
func (hermes) Detect(g func(string) string) []string {
	if h := trimmed(g, "HERMES_HOME"); h != "" {
		return []string{"HERMES_HOME=" + h}
	}
	return nil
}
func (hermes) Build(i Invocation) (Spawn, error) {
	if err := noMCP("hermes", i); err != nil {
		return Spawn{}, err
	}
	a := []string{"hermes", "-z", prompt(i)}
	a = opt(a, "-m", i.Model)
	a = opt(a, "--reasoning", i.Effort)
	if i.RunDir != "" {
		a = append(a, "--usage-file", filepath.Join(i.RunDir, "usage.json")) // read by efk after exit
	}
	return Spawn{Argv: a}, nil
}

// antigravity: `agy -p <prompt> --dangerously-skip-permissions [--model M] [--effort E]`
// (adapters/antigravity.yaml). --model and --effort are verified against `agy 1.5.20 --help`;
// live probes: agy rejects a provider-prefixed model (google/..., anthropic/...) and exits 1 when
// an effort-suffixed model (gemini-3.8-flash-low) is combined with --effort.
type antigravity struct{}

// AntigravityModel strips the provider prefixes agy does not accept.
func AntigravityModel(m string) string { return stripProvider(stripProvider(m, "google"), "anthropic") }

// AntigravityEffortConflict reports whether model already encodes an effort level in its name,
// which agy refuses to combine with --effort.
func AntigravityEffortConflict(model string) bool {
	m := AntigravityModel(model)
	for _, s := range []string{"-low", "-medium", "-high", "-xhigh", "-max"} {
		if strings.HasSuffix(m, s) {
			return true
		}
	}
	return false
}

func (antigravity) ID() string { return "antigravity" }
func (antigravity) KnownModel(m string) bool {
	return hasPrefix(AntigravityModel(m), "gemini-", "claude-")
}
func (antigravity) Detect(func(string) string) []string { return nil }
func (antigravity) Build(i Invocation) (Spawn, error) {
	if err := noMCP("antigravity", i); err != nil {
		return Spawn{}, err
	}
	a := []string{"agy", "-p", prompt(i), "--dangerously-skip-permissions"}
	a = opt(a, "--model", AntigravityModel(i.Model))
	a = opt(a, "--effort", i.Effort)
	a = append(a, "--output-format", "stream-json")
	return Spawn{Argv: a, NDJSON: true}, nil
}

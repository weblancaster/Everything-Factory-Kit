package harness

import (
	"encoding/json"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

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
	a = opt(a, "--effort", i.Effort)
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
			keys := make([]string, 0, len(s.Env))
			for ek := range s.Env {
				keys = append(keys, ek)
			}
			sort.Strings(keys)
			kv := make([]string, len(keys))
			for n, ek := range keys {
				kv[n] = ek + "=" + strconv.Quote(s.Env[ek])
			}
			a = append(a, "-c", k+".env={"+strings.Join(kv, ",")+"}")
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
	sp := Spawn{Argv: a}
	if len(i.MCP) > 0 {
		sp.Files = map[string][]byte{filepath.Join(i.Workspace, ".pi", "mcp.json"): mcpJSON(i.MCP)}
	}
	return sp, nil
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
	return Spawn{Argv: a}, nil
}

// antigravity: `agy -p <prompt> --dangerously-skip-permissions` (adapters/antigravity.yaml).
type antigravity struct{}

func (antigravity) ID() string { return "antigravity" }
func (antigravity) KnownModel(m string) bool {
	m = stripProvider(stripProvider(m, "google"), "anthropic")
	return hasPrefix(m, "gemini-", "claude-")
}
func (antigravity) Detect(func(string) string) []string { return nil }
func (antigravity) Build(i Invocation) (Spawn, error) {
	if err := noMCP("antigravity", i); err != nil {
		return Spawn{}, err
	}
	a := []string{"agy", "-p", prompt(i), "--dangerously-skip-permissions"}
	a = opt(a, "--model", i.Model)
	a = opt(a, "--effort", i.Effort)
	return Spawn{Argv: a}, nil
}

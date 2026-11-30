// Package harness turns a role (model, effort, MCP servers) into the argv of one non-interactive
// harness run. Adapters are ported from adapters/*.yaml (flags) and src/harness/adapters/*
// (detection). Runtime package; never runs the harness itself (internal/worker does).
package harness

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Prompt is the one instruction every adapter passes: read the capsule, write result.json, stop.
const Prompt = "Read the file %s and follow it exactly. Write result.json where it says, then stop."

// Invocation is one run's inputs.
type Invocation struct {
	Model, Effort, CapsulePath, RunDir, Workspace string
	MCP                                           []MCPServer
}

// MCPServer is a stdio MCP server wired into one run (M7/M8 use it for kit tools and brokers).
type MCPServer struct {
	Name    string            `json:"-"`
	Command string            `json:"command"`
	Args    []string          `json:"args,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
}

// Spawn is what to run: argv (exec'd directly, no shell) plus files to write first.
type Spawn struct {
	Argv  []string
	Files map[string][]byte // absolute path → content
	// NDJSON marks a harness whose stdout is NDJSON events (verified: agy --output-format
	// stream-json, pi --mode json). The worker redacts them leaf by leaf and efk reads usage from
	// the stream; claude, codex and hermes stay in text mode.
	NDJSON bool
}

// Adapter builds argv for one harness.
type Adapter interface {
	ID() string
	KnownModel(model string) bool
	Build(Invocation) (Spawn, error)
	Detect(getenv func(string) string) []string
}

var adapters = map[string]Adapter{
	"claude-code": claude{}, "codex": codex{}, "pi": pi{}, "hermes": hermes{}, "antigravity": antigravity{},
}

// IDs lists adapter ids, sorted.
func IDs() []string {
	ids := make([]string, 0, len(adapters))
	for id := range adapters {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// Get returns the adapter id or HARNESS_UNKNOWN.
func Get(id string) (Adapter, error) {
	if a, ok := adapters[id]; ok {
		return a, nil
	}
	return nil, efkerr.New("HARNESS_UNKNOWN", fmt.Sprintf("unknown harness %q (known: %s)", id, strings.Join(IDs(), ", ")))
}

// Detect returns the first adapter (fixed order) whose env signals are present, else "".
func Detect(getenv func(string) string) (string, []string) {
	for _, id := range []string{"claude-code", "hermes", "pi"} {
		if sig := adapters[id].Detect(getenv); len(sig) > 0 {
			return id, sig
		}
	}
	return "", nil
}

// --- helpers ---

func prompt(i Invocation) string { return fmt.Sprintf(Prompt, i.CapsulePath) }

func opt(argv []string, flag, v string) []string {
	if v == "" {
		return argv
	}
	return append(argv, flag, v)
}

// stripProvider drops a "provider/" prefix for single-vendor CLIs.
func stripProvider(m, provider string) string { return strings.TrimPrefix(m, provider+"/") }

func hasPrefix(m string, ps ...string) bool {
	for _, p := range ps {
		if strings.HasPrefix(m, p) {
			return true
		}
	}
	return false
}

func noMCP(id string, i Invocation) error {
	if len(i.MCP) > 0 {
		return efkerr.New("HARNESS_MCP_UNSUPPORTED", fmt.Sprintf("%s has no verified per-run MCP flag; %d server(s) requested", id, len(i.MCP)))
	}
	return nil
}

// mcpJSON is the {"mcpServers":{name:{command,args,env}}} file claude-code and pi read.
func mcpJSON(srv []MCPServer) []byte {
	m := map[string]MCPServer{}
	for _, s := range srv {
		m[s.Name] = s
	}
	b, _ := json.Marshal(map[string]any{"mcpServers": m})
	return b
}

func trimmed(getenv func(string) string, k string) string { return strings.TrimSpace(getenv(k)) }

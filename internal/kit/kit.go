// Package kit is the catalogue of tools a factory can add per stage (MCP servers, CLIs, skills,
// checks), the deterministic suggester, and the wiring rule: a tool that provides an effect-gated
// capability is wired only to the kernel's effect executor, never into a worker run.
package kit

import (
	"embed"
	"fmt"
	"io/fs"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
)

//go:embed catalog/*.yaml
var catalogFS embed.FS

// Server is a stdio MCP server command.
type Server struct {
	Command string            `yaml:"command" json:"command"`
	Args    []string          `yaml:"args,omitempty" json:"args,omitempty"`
	Env     map[string]string `yaml:"env,omitempty" json:"env,omitempty"`
}

// Entry is one catalogue item.
type Entry struct {
	ID         string   `yaml:"id" json:"id"`
	Type       string   `yaml:"type" json:"type"` // mcp | cli | skill | agent | check
	Stages     []string `yaml:"stages" json:"stages"`
	Domains    []string `yaml:"domains" json:"domains"`
	Trust      string   `yaml:"trust" json:"trust"` // official | verified | community
	Status     string   `yaml:"status" json:"status"`
	Source     string   `yaml:"source" json:"source"`
	Provides   []string `yaml:"provides" json:"provides"`
	Requires   []string `yaml:"requires,omitempty" json:"requires,omitempty"`
	EffectGate string   `yaml:"effect_gate,omitempty" json:"effect_gate,omitempty"`
	WorkerMCP  *Server  `yaml:"worker_mcp,omitempty" json:"worker_mcp,omitempty"`
	KernelMCP  *Server  `yaml:"kernel_mcp,omitempty" json:"kernel_mcp,omitempty"`
	Toolchains []string `yaml:"toolchains,omitempty" json:"toolchains,omitempty"`
	Why        string   `yaml:"why" json:"why"`
}

var (
	types  = map[string]bool{"mcp": true, "cli": true, "skill": true, "agent": true, "check": true}
	trusts = map[string]int{"official": 3, "verified": 2, "community": 1}
	stages = map[string]bool{"PLAN": true, "PLAN_REVIEW": true, "PRODUCE": true, "VERIFY": true, "RELEASE": true}
)

// Catalog returns the embedded catalogue sorted by id. It panics on a malformed embedded entry
// (a build-time bug, caught by TestCatalogValid).
func Catalog() []Entry {
	out, err := load(catalogFS)
	if err != nil {
		panic(err)
	}
	return out
}

func load(fsys fs.FS) ([]Entry, error) {
	names, _ := fs.Glob(fsys, "catalog/*.yaml")
	var out []Entry
	for _, n := range names {
		b, _ := fs.ReadFile(fsys, n)
		var e Entry
		dec := yaml.NewDecoder(strings.NewReader(string(b)))
		dec.KnownFields(true)
		if err := dec.Decode(&e); err != nil {
			return nil, fmt.Errorf("%s: %w", n, err)
		}
		if err := e.validate(); err != nil {
			return nil, fmt.Errorf("%s: %w", n, err)
		}
		if "catalog/"+e.ID+".yaml" != n {
			return nil, fmt.Errorf("%s: id %q does not match the file name", n, e.ID)
		}
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (e Entry) validate() error {
	switch {
	case e.ID == "" || e.Why == "" || e.Source == "":
		return fmt.Errorf("id, why and source are required")
	case !types[e.Type]:
		return fmt.Errorf("type %q", e.Type)
	case trusts[e.Trust] == 0:
		return fmt.Errorf("trust %q", e.Trust)
	case len(e.Stages) == 0 || len(e.Provides) == 0:
		return fmt.Errorf("stages and provides are required")
	case e.WorkerMCP != nil && e.Type != "mcp":
		return fmt.Errorf("worker_mcp on a non-mcp entry")
	}
	for _, s := range e.Stages {
		if !stages[s] {
			return fmt.Errorf("stage %q", s)
		}
	}
	return nil
}

// Find returns the catalogue entry with id.
func Find(id string) (Entry, error) {
	for _, e := range Catalog() {
		if e.ID == id {
			return e, nil
		}
	}
	return Entry{}, efkerr.New("KIT_UNKNOWN", fmt.Sprintf("no catalogue entry %q (see `efk kit list`)", id))
}

// Gated reports whether capability c is behind the entry's effect gate (the gate itself or a
// dotted child of it, e.g. gate social.post covers social.post.x).
func (e Entry) Gated(c string) bool {
	g := e.EffectGate
	return g != "" && (c == g || strings.HasPrefix(c, g+"."))
}

// WorkerTools is what a worker may use from this entry: provides minus anything gated.
func (e Entry) WorkerTools() []string {
	var out []string
	for _, c := range e.Provides {
		if !e.Gated(c) {
			out = append(out, c)
		}
	}
	return out
}

// WorkerServer is the MCP server a worker run gets for this entry at stage, or nil. Rule: an
// entry with an effect gate reaches workers only through its separate worker_mcp (which must not
// expose the gated tools); kernel_mcp never does.
func (e Entry) WorkerServer(stage string) *harness.MCPServer {
	if e.Type != "mcp" || e.WorkerMCP == nil || !has(e.Stages, stage) || len(e.WorkerTools()) == 0 {
		return nil
	}
	return &harness.MCPServer{Name: e.ID, Command: e.WorkerMCP.Command, Args: e.WorkerMCP.Args, Env: e.WorkerMCP.Env}
}

// WorkerServers wires the installed ids into a run at stage, in id order.
func WorkerServers(installed []string, stage string) []harness.MCPServer {
	ids := append([]string(nil), installed...)
	sort.Strings(ids)
	var out []harness.MCPServer
	for _, id := range ids {
		e, err := Find(id)
		if err != nil {
			continue
		}
		if s := e.WorkerServer(stage); s != nil {
			out = append(out, *s)
		}
	}
	return out
}

// Suggestion is one ranked recommendation.
type Suggestion struct {
	ID    string `json:"id"`
	Stage string `json:"stage"`
	Score int    `json:"score"`
	Why   string `json:"why"`
}

// Suggest ranks catalogue entries for the factory's domains and the stages its roles use.
// Deterministic: score = stage gap (a used stage nothing installed covers: 4, covered: 1) ×
// domain match (2 for an entry that shares a domain with the factory) × trust (official 3,
// verified 2, community 1); ties by id. An entry that shares no domain is skipped, so a factory
// with no domains gets no suggestions. Installed entries and entries for stages no role uses are
// skipped; each entry is listed once, at its best stage.
func Suggest(domains, usedStages, installed []string) []Suggestion {
	inst := map[string]bool{}
	covered := map[string]bool{}
	for _, id := range installed {
		inst[id] = true
		if e, err := Find(id); err == nil {
			for _, s := range e.Stages {
				covered[s] = true
			}
		}
	}
	var out []Suggestion
	for _, e := range Catalog() {
		if inst[e.ID] {
			continue
		}
		dm := 0
		for _, d := range e.Domains {
			if has(domains, d) {
				dm = 2
			}
		}
		if dm == 0 {
			continue
		}
		best := Suggestion{}
		for _, s := range e.Stages {
			if !has(usedStages, s) {
				continue
			}
			gap := 1
			if !covered[s] {
				gap = 4
			}
			if sc := gap * dm * trusts[e.Trust]; sc > best.Score {
				best = Suggestion{ID: e.ID, Stage: s, Score: sc, Why: e.Why}
			}
		}
		if best.Score > 0 {
			out = append(out, best)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Score != out[j].Score {
			return out[i].Score > out[j].Score
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func has(xs []string, x string) bool {
	for _, y := range xs {
		if y == x {
			return true
		}
	}
	return false
}

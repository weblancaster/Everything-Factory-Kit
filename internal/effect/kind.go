// Package effect declares effect kinds and runs the propose → policy → approve → execute pipeline.
// Agents only propose; executors run inside the kernel.
package effect

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

// Reversibility is owned by policy (so policy need not import effect); aliased here.
type Reversibility = policy.Reversibility

const (
	Reversible   = policy.Reversible
	Irreversible = policy.Irreversible
	Financial    = policy.Financial
)

type Kind struct {
	Name          string
	Pack          string
	Reversibility Reversibility
	Schema        []byte // JSON Schema for params
	Execute       Executor
	Reconcile     Reconciler // required when Reversibility == Financial
	// Secrets names the secrets the executor reads; workers must never get them (M4 config check).
	Secrets []string

	schema *jsonschema.Schema
}

type Executor func(ctx context.Context, effectID string, params json.RawMessage, env ExecEnv) (json.RawMessage, error)

// Reconciler reports the real outcome of an interrupted execution: done=true with the outcome
// if it happened, err=ErrNotExecuted if it provably never happened, done=false to retry later.
type Reconciler func(ctx context.Context, effectID string, env ExecEnv) (done bool, outcome json.RawMessage, err error)

type ExecEnv struct {
	Workspace string
	Secrets   SecretSource
	// Params is set for Reconcile calls only: the bound params of the interrupted effect.
	Params json.RawMessage
}

type SecretSource interface {
	Get(name string) (string, error)
}

type Registry struct {
	kinds map[string]Kind
	// Blobs stores param bodies (the log keeps only params_sha256).
	Blobs eventlog.Blobs
	// Env is passed to executors and reconcilers. Secrets live here, never in worker env.
	Env ExecEnv
	// LockDir holds per-effect execution locks. Empty → <Blobs.Dir>/../../locks
	// (i.e. .factory/locks for the standard .factory/blobs/sha256 layout).
	LockDir string
}

func NewRegistry() *Registry { return &Registry{kinds: map[string]Kind{}} }

// Register adds k. Duplicate name, bad schema, nil executor, or Financial without Reconcile → error.
func (r *Registry) Register(k Kind) error {
	switch {
	case k.Name == "":
		return fmt.Errorf("effect kind: empty name")
	case r.kinds[k.Name].Name != "":
		return fmt.Errorf("effect kind %s: already registered", k.Name)
	case k.Execute == nil:
		return fmt.Errorf("effect kind %s: no executor", k.Name)
	case k.Reversibility == Financial && k.Reconcile == nil:
		return fmt.Errorf("effect kind %s: financial kinds need Reconcile", k.Name)
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(k.Schema))
	if err != nil {
		return fmt.Errorf("effect kind %s: schema: %w", k.Name, err)
	}
	c := jsonschema.NewCompiler()
	url := "efk:///effect/" + k.Name + ".json"
	if err := c.AddResource(url, doc); err != nil {
		return fmt.Errorf("effect kind %s: schema: %w", k.Name, err)
	}
	if k.schema, err = c.Compile(url); err != nil {
		return fmt.Errorf("effect kind %s: schema: %w", k.Name, err)
	}
	r.kinds[k.Name] = k
	return nil
}

func (r *Registry) Get(name string) (Kind, bool) {
	k, ok := r.kinds[name]
	return k, ok
}

// Kinds returns every registered kind sorted by name.
func (r *Registry) Kinds() []Kind {
	out := make([]Kind, 0, len(r.kinds))
	for _, k := range r.kinds {
		out = append(out, k)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// Validate checks params against the kind's schema (EFFECT_UNKNOWN / EFFECT_INVALID).
func (r *Registry) Validate(name string, params json.RawMessage) error {
	k, ok := r.kinds[name]
	if !ok {
		return efkerr.New("EFFECT_UNKNOWN", "unknown effect kind "+name)
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(params))
	if err != nil {
		return efkerr.New("EFFECT_INVALID", name+": params are not JSON: "+err.Error())
	}
	if err := k.schema.Validate(inst); err != nil {
		return efkerr.New("EFFECT_INVALID", name+": "+err.Error())
	}
	return nil
}

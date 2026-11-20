package config

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed factory.v2.schema.json
var schemaJSON []byte

// Schema returns the embedded v2 schema (byte-identical to schema/factory.v2.schema.json).
func Schema() []byte { return schemaJSON }

var compiled = sync.OnceValues(func() (*jsonschema.Schema, error) {
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(schemaJSON))
	if err != nil {
		return nil, err
	}
	c := jsonschema.NewCompiler()
	if err := c.AddResource("factory.v2.schema.json", doc); err != nil {
		return nil, err
	}
	return c.Compile("factory.v2.schema.json")
})

// node is the subset of JSON Schema the config package walks (classes, defaults, docs).
type node struct {
	Type        any              `json:"type"`
	Description string           `json:"description"`
	Default     any              `json:"default"`
	Enum        []any            `json:"enum"`
	Class       string           `json:"x-efk-class"`
	Properties  map[string]*node `json:"properties"`
	Additional  json.RawMessage  `json:"additionalProperties"`
	Items       *node            `json:"items"`
	Minimum     *int64           `json:"minimum"`
	Maximum     *int64           `json:"maximum"`
	Pattern     string           `json:"pattern"`
}

// sub returns the child schema for key k (named property, else additionalProperties schema).
func (n *node) sub(k string) *node {
	if n == nil {
		return nil
	}
	if c, ok := n.Properties[k]; ok {
		return c
	}
	return n.additional()
}

func (n *node) additional() *node {
	if n == nil || len(n.Additional) == 0 || n.Additional[0] != '{' {
		return nil
	}
	var a node
	if json.Unmarshal(n.Additional, &a) != nil {
		return nil
	}
	return &a
}

func (n *node) typ() string {
	if s, ok := n.Type.(string); ok {
		return s
	}
	return ""
}

var root = sync.OnceValue(func() *node {
	var n node
	if err := json.Unmarshal(schemaJSON, &n); err != nil {
		panic("config: embedded schema: " + err.Error())
	}
	return &n
})

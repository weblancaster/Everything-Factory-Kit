package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Options carries facts Load needs from outside the config package.
type Options struct {
	// Kinds maps each registered effect kind to the secret names its executor reads.
	// nil skips the effect-kind and secret checks (e.g. `efk config docs`).
	Kinds map[string][]string
	// RefuseReservedEnv refuses ReservedEnv names in roles.<id>.env_allow (ENV_ALLOW_RESERVED).
	// Strict commands set it (apply, config check, config set); loading an applied factory
	// leaves it off, so an older allowlist keeps loading and worker.Env drops the names.
	RefuseReservedEnv bool
}

// Problem is one config error, located when possible.
type Problem struct {
	Code string
	Line int
	Msg  string
}

// Load reads, validates and decodes a config file. All problems are reported at once.
func Load(path string, o Options) (*Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, efkerr.New("CONFIG_NOT_FOUND", path+" does not exist")
		}
		return nil, err
	}
	return Parse(filepath.Base(path), b, o)
}

// Parse validates and decodes config bytes; name is used in messages (`efk.yaml:12 …`).
func Parse(name string, b []byte, o Options) (*Config, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal(b, &doc); err != nil {
		return nil, efkerr.New("CONFIG_INVALID", name+": "+err.Error())
	}
	top := &doc
	if doc.Kind == yaml.DocumentNode && len(doc.Content) > 0 {
		top = doc.Content[0]
	}
	if doc.Kind == 0 { // empty file
		return &Config{}, nil
	}
	var probs []Problem
	unknownKeys(top, root(), "", &probs)
	probs = append(probs, schemaProblems(top)...)
	var c Config
	if len(probs) == 0 {
		dec := yaml.NewDecoder(bytes.NewReader(b))
		dec.KnownFields(true)
		if err := dec.Decode(&c); err != nil {
			probs = append(probs, Problem{Code: "CONFIG_INVALID", Msg: err.Error()})
		} else {
			probs = append(probs, Semantic(&c, top, o)...)
		}
	}
	if len(probs) > 0 {
		return nil, problemsErr(name, probs)
	}
	return &c, nil
}

func problemsErr(name string, probs []Problem) error {
	sort.SliceStable(probs, func(i, j int) bool { return probs[i].Line < probs[j].Line })
	msgs := make([]string, len(probs))
	code := ""
	for i, p := range probs {
		loc := name
		if p.Line > 0 {
			loc += ":" + strconv.Itoa(p.Line)
		}
		msgs[i] = loc + " " + p.Msg
		if code == "" || code == "CONFIG_INVALID" {
			code = p.Code
		}
	}
	return efkerr.New(code, strings.Join(msgs, "; "))
}

// unknownKeys walks mapping keys against the schema and reports every unknown key with a suggestion.
func unknownKeys(n *yaml.Node, s *node, path string, probs *[]Problem) {
	if n == nil || s == nil || n.Kind != yaml.MappingNode {
		return
	}
	for i := 0; i+1 < len(n.Content); i += 2 {
		k, v := n.Content[i], n.Content[i+1]
		child := s.sub(k.Value)
		if child == nil {
			if string(s.Additional) == "false" {
				msg := fmt.Sprintf("unknown key %q", k.Value)
				if best := suggest(k.Value, s.Properties); best != "" {
					msg += fmt.Sprintf(" (did you mean %q?)", best)
				}
				*probs = append(*probs, Problem{Code: "CONFIG_INVALID", Line: k.Line, Msg: msg})
			}
			continue
		}
		unknownKeys(v, child, path+"."+k.Value, probs)
	}
}

func suggest(k string, props map[string]*node) string {
	best, bestD := "", 3
	names := make([]string, 0, len(props))
	for p := range props {
		names = append(names, p)
	}
	sort.Strings(names)
	for _, p := range names {
		if d := levenshtein(k, p); d < bestD {
			best, bestD = p, d
		}
	}
	return best
}

func levenshtein(a, b string) int {
	prev := make([]int, len(b)+1)
	for j := range prev {
		prev[j] = j
	}
	for i := 1; i <= len(a); i++ {
		cur := make([]int, len(b)+1)
		cur[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			cur[j] = min(prev[j]+1, cur[j-1]+1, prev[j-1]+cost)
		}
		prev = cur
	}
	return prev[len(b)]
}

// schemaProblems validates the document against the JSON Schema, skipping additionalProperties
// failures (unknownKeys already reported them with suggestions).
func schemaProblems(top *yaml.Node) []Problem {
	var v any
	if err := top.Decode(&v); err != nil {
		return []Problem{{Code: "CONFIG_INVALID", Line: top.Line, Msg: err.Error()}}
	}
	return validateValue(v, top)
}

// schemaProblemsValue validates an already-decoded tree (e.g. the merged effective config).
func schemaProblemsValue(v any) []Problem { return validateValue(v, nil) }

func validateValue(v any, top *yaml.Node) []Problem {
	inst, err := toJSON(v)
	if err != nil {
		return []Problem{{Code: "CONFIG_INVALID", Msg: err.Error()}}
	}
	sch, err := compiled()
	if err != nil {
		return []Problem{{Code: "INTERNAL", Msg: err.Error()}}
	}
	err = sch.Validate(inst)
	var ve *jsonschema.ValidationError
	if !errors.As(err, &ve) {
		return nil
	}
	var probs []Problem
	for _, u := range ve.BasicOutput().Errors {
		if u.Error == nil || strings.HasSuffix(u.KeywordLocation, "/additionalProperties") {
			continue
		}
		msg := u.Error.String()
		if msg == "validation failed" || strings.HasPrefix(msg, "additional properties") {
			continue
		}
		key := strings.TrimPrefix(strings.ReplaceAll(u.InstanceLocation, "/", "."), ".")
		if key != "" {
			msg = key + ": " + msg
		}
		ln := 0
		if top != nil {
			ln = lineAt(top, u.InstanceLocation)
		}
		probs = append(probs, Problem{Code: "CONFIG_INVALID", Line: ln, Msg: msg})
	}
	return probs
}

// toJSON normalizes a YAML-decoded value into what the JSON Schema validator expects.
func toJSON(v any) (any, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return jsonschema.UnmarshalJSON(bytes.NewReader(b))
}

// lineAt finds the line of the YAML node at a JSON pointer ("/roles/x/model").
func lineAt(n *yaml.Node, ptr string) int {
	line := n.Line
	for _, seg := range strings.Split(strings.TrimPrefix(ptr, "/"), "/") {
		if seg == "" {
			continue
		}
		seg = strings.ReplaceAll(strings.ReplaceAll(seg, "~1", "/"), "~0", "~")
		switch n.Kind {
		case yaml.MappingNode:
			found := false
			for i := 0; i+1 < len(n.Content); i += 2 {
				if n.Content[i].Value == seg {
					line, n, found = n.Content[i].Line, n.Content[i+1], true
					break
				}
			}
			if !found {
				return line
			}
		case yaml.SequenceNode:
			i, err := strconv.Atoi(seg)
			if err != nil || i >= len(n.Content) {
				return line
			}
			n = n.Content[i]
			line = n.Line
		default:
			return line
		}
	}
	return line
}

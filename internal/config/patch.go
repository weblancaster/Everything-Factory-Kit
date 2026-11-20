package config

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"strconv"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Edit sets one dotted key to a value (string, int64, bool or []string).
type Edit struct {
	Key   string
	Value any
}

// Coerce parses a CLI value for key using the schema type: integer, boolean, string, or a
// list of strings (YAML flow `[a, b]`, or a comma-separated list). Unknown or non-editable
// keys are refused.
func Coerce(key, raw string) (Edit, error) {
	n, tmpl := leafNode(key)
	if n == nil {
		return Edit{}, efkerr.New("CONFIG_UNKNOWN_KEY", key+" is not a config key (efk config docs)")
	}
	if !settable(n) || readOnlyV1(tmpl) {
		return Edit{}, efkerr.New("CONFIG_KEY_READ_ONLY", key+" cannot be set with `efk config set`; edit .factory/efk.yaml by hand")
	}
	bad := func(want string) (Edit, error) {
		return Edit{}, efkerr.New("CONFIG_INVALID", fmt.Sprintf("%s: %q is not %s", key, raw, want))
	}
	switch n.typ() {
	case "integer":
		v, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
		if err != nil {
			return bad("an integer")
		}
		return Edit{key, v}, nil
	case "boolean":
		switch raw {
		case "true":
			return Edit{key, true}, nil
		case "false":
			return Edit{key, false}, nil
		}
		return bad("true or false")
	case "array":
		var list []string
		t := strings.TrimSpace(raw)
		if strings.HasPrefix(t, "[") {
			if err := yaml.Unmarshal([]byte(t), &list); err != nil {
				return bad("a list of strings")
			}
		} else if t != "" {
			for _, s := range strings.Split(t, ",") {
				if s = strings.TrimSpace(s); s != "" {
					list = append(list, s)
				}
			}
		}
		if list == nil {
			list = []string{}
		}
		return Edit{key, list}, nil
	}
	return Edit{key, raw}, nil
}

func unsupported(key, why string) error {
	return efkerr.New("CONFIG_UNSUPPORTED_YAML", key+": "+why+"; edit it in the raw YAML tab or by hand")
}

// Patch applies edits to config bytes by splicing only the target text (comments, order,
// quoting and every other byte are kept). Flow-style parents, anchors/aliases, merge keys and
// multi-line scalars at the target are refused with CONFIG_UNSUPPORTED_YAML. The result is
// re-parsed and must equal the intended tree.
func Patch(src []byte, edits []Edit) ([]byte, error) {
	out := src
	for _, e := range edits {
		var before any
		if err := yaml.Unmarshal(out, &before); err != nil {
			return nil, efkerr.New("CONFIG_INVALID", err.Error())
		}
		next, err := patchOne(out, e)
		if err != nil {
			return nil, err
		}
		var after any
		if err := yaml.Unmarshal(next, &after); err != nil {
			return nil, unsupported(e.Key, "the edit did not re-parse ("+err.Error()+")")
		}
		want := setGeneric(before, strings.Split(e.Key, "."), generic(e.Value))
		if !reflect.DeepEqual(normalize(after), normalize(want)) {
			return nil, unsupported(e.Key, "the edit changed more than the key")
		}
		out = next
	}
	return out, nil
}

// generic converts an edit value to what yaml.Unmarshal into `any` would produce.
func generic(v any) any {
	switch t := v.(type) {
	case int64:
		return int(t)
	case []string:
		l := make([]any, len(t))
		for i, s := range t {
			l[i] = s
		}
		return l
	}
	return v
}

func normalize(v any) any {
	b, _ := json.Marshal(v)
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func setGeneric(doc any, path []string, v any) any {
	m, ok := doc.(map[string]any)
	if !ok || m == nil {
		m = map[string]any{}
	}
	cp := map[string]any{}
	for k, x := range m {
		cp[k] = x
	}
	if len(path) == 1 {
		cp[path[0]] = v
		return cp
	}
	cp[path[0]] = setGeneric(cp[path[0]], path[1:], v)
	return cp
}

// lines gives byte offsets of line starts.
type text struct {
	b     []byte
	start []int
}

func newText(b []byte) *text {
	t := &text{b: b, start: []int{0}}
	for i, c := range b {
		if c == '\n' {
			t.start = append(t.start, i+1)
		}
	}
	return t
}

// off converts a yaml.v3 1-based line and rune column to a byte offset.
func (t *text) off(line, col int) int {
	o := t.start[line-1]
	for i := 1; i < col && o < len(t.b); i++ {
		_, n := utf8.DecodeRune(t.b[o:])
		o += n
	}
	return o
}

func (t *text) lineEnd(line int) int {
	if line < len(t.start) {
		return t.start[line] - 1
	}
	return len(t.b)
}

func (t *text) lineText(line int) string { return string(t.b[t.start[line-1]:t.lineEnd(line)]) }

func indentOf(s string) int { return len(s) - len(strings.TrimLeft(s, " ")) }

// scalarEnd returns the byte offset just past the scalar starting at o (single line only).
func (t *text) scalarEnd(o int, n *yaml.Node) (int, bool) {
	end := bytes.IndexByte(t.b[o:], '\n')
	if end < 0 {
		end = len(t.b) - o
	}
	line := t.b[o : o+end]
	switch n.Style {
	case yaml.DoubleQuotedStyle:
		for i := 1; i < len(line); i++ {
			if line[i] == '\\' {
				i++
				continue
			}
			if line[i] == '"' {
				return o + i + 1, true
			}
		}
		return 0, false
	case yaml.SingleQuotedStyle:
		for i := 1; i < len(line); i++ {
			if line[i] == '\'' {
				if i+1 < len(line) && line[i+1] == '\'' {
					i++
					continue
				}
				return o + i + 1, true
			}
		}
		return 0, false
	case 0, yaml.TaggedStyle:
		e := len(line)
		if i := bytes.Index(line, []byte(" #")); i >= 0 {
			e = i
		}
		if strings.HasPrefix(string(line), "#") {
			e = 0
		}
		return o + len(bytes.TrimRight(line[:e], " \t\r")), true
	}
	return 0, false
}

// spanOK re-parses the scalar text and checks it is the node's whole value on one line.
func spanOK(s string, n *yaml.Node) bool {
	if s == "" {
		return n.Tag == "!!null"
	}
	var v yaml.Node
	if yaml.Unmarshal([]byte(s), &v) != nil || len(v.Content) != 1 {
		return false
	}
	return v.Content[0].Kind == yaml.ScalarNode && v.Content[0].Value == n.Value
}

func hasAnchor(n *yaml.Node) bool {
	if n.Kind == yaml.AliasNode || n.Anchor != "" {
		return true
	}
	for _, c := range n.Content {
		if hasAnchor(c) {
			return true
		}
	}
	return false
}

// lastLine is the deepest line any node of n starts on.
func lastLine(n *yaml.Node) int {
	l := n.Line
	for _, c := range n.Content {
		if x := lastLine(c); x > l {
			l = x
		}
	}
	return l
}

func patchOne(src []byte, e Edit) ([]byte, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal(src, &doc); err != nil {
		return nil, efkerr.New("CONFIG_INVALID", err.Error())
	}
	t := newText(src)
	path := strings.Split(e.Key, ".")
	if doc.Kind == 0 || len(doc.Content) == 0 {
		return insertAt(src, len(src), 0, path, e.Value)
	}
	m := doc.Content[0]
	if m.Kind != yaml.MappingNode {
		return nil, unsupported(e.Key, "the file is not a mapping")
	}
	for i, seg := range path {
		if m.Kind == yaml.AliasNode || m.Anchor != "" {
			return nil, unsupported(e.Key, "an anchor or alias is on the path")
		}
		if m.Style&yaml.FlowStyle != 0 {
			return nil, unsupported(e.Key, "a flow-style mapping is on the path")
		}
		var key, val *yaml.Node
		for j := 0; j+1 < len(m.Content); j += 2 {
			if m.Content[j].Value == "<<" {
				return nil, unsupported(e.Key, "a merge key is on the path")
			}
			if m.Content[j].Value == seg {
				key, val = m.Content[j], m.Content[j+1]
			}
		}
		rest := path[i:]
		if key == nil { // insert after the mapping's last entry, at its indent
			ind := m.Content[0].Column - 1
			if len(m.Content) == 0 {
				return nil, unsupported(e.Key, "an empty mapping is on the path")
			}
			return insertAt(src, t.afterBlock(lastLine(m), ind), ind, rest, e.Value)
		}
		if hasAnchor(val) {
			return nil, unsupported(e.Key, "an anchor or alias is at the target")
		}
		if i < len(path)-1 {
			if val.Kind == yaml.ScalarNode && val.Tag == "!!null" && val.Value == "" {
				ind := key.Column - 1 + 2
				return insertAt(src, t.afterBlock(key.Line, key.Column-1), ind, path[i+1:], e.Value)
			}
			if val.Kind != yaml.MappingNode {
				return nil, unsupported(e.Key, seg+" is not a mapping")
			}
			m = val
			continue
		}
		return replaceValue(t, key, val, e)
	}
	return nil, unsupported(e.Key, "empty key")
}

// afterBlock is the byte offset of the first line after line `from` that is not part of a
// block more indented than ind (blank lines inside such a block are skipped too).
func (t *text) afterBlock(from, ind int) int {
	j := from + 1
	n := len(t.start)
	if len(t.b) > 0 && t.b[len(t.b)-1] == '\n' {
		n-- // the empty "line" after the trailing newline
	}
	for j <= n {
		s := t.lineText(j)
		if strings.TrimSpace(s) == "" {
			k := j + 1
			for k <= n && strings.TrimSpace(t.lineText(k)) == "" {
				k++
			}
			if k <= n && indentOf(t.lineText(k)) > ind && !strings.HasPrefix(strings.TrimSpace(t.lineText(k)), "#") {
				j = k
				continue
			}
			break
		}
		if indentOf(s) <= ind {
			break
		}
		j++
	}
	if j > n {
		return len(t.b)
	}
	return t.start[j-1]
}

func insertAt(src []byte, at, ind int, path []string, v any) ([]byte, error) {
	var b strings.Builder
	if at == len(src) && len(src) > 0 && src[len(src)-1] != '\n' {
		b.WriteString("\n")
	}
	for i, seg := range path {
		pad := strings.Repeat(" ", ind+2*i)
		if i < len(path)-1 {
			b.WriteString(pad + seg + ":\n")
			continue
		}
		val, err := render(v, 0)
		if err != nil {
			return nil, err
		}
		b.WriteString(pad + seg + ": " + val + "\n")
	}
	out := append([]byte{}, src[:at]...)
	out = append(out, b.String()...)
	return append(out, src[at:]...), nil
}

func replaceValue(t *text, key, val *yaml.Node, e Edit) ([]byte, error) {
	splice := func(a, z int, s string) []byte {
		out := append([]byte{}, t.b[:a]...)
		out = append(out, s...)
		return append(out, t.b[z:]...)
	}
	if list, ok := e.Value.([]string); ok {
		if val.Kind == yaml.ScalarNode && val.Tag == "!!null" {
			a := t.off(key.Line, key.Column)
			ke, _ := t.scalarEnd(a, key)
			colon := ke + bytes.IndexByte(t.b[ke:], ':') + 1
			return splice(colon, colon, " "+flowList(list)), nil
		}
		if val.Kind != yaml.SequenceNode {
			return nil, unsupported(e.Key, "the current value is not a list")
		}
		for _, c := range val.Content {
			if c.Kind != yaml.ScalarNode || c.Style&(yaml.LiteralStyle|yaml.FoldedStyle) != 0 {
				return nil, unsupported(e.Key, "a list item is not a one-line scalar")
			}
		}
		if val.Style&yaml.FlowStyle != 0 {
			if val.Line != lastLine(val) {
				return nil, unsupported(e.Key, "a multi-line flow list")
			}
			a := t.off(val.Line, val.Column)
			z := a + bytes.IndexByte(t.b[a:], ']') + 1
			if z <= a || bytes.IndexByte(t.b[a:z], '\n') >= 0 {
				return nil, unsupported(e.Key, "a multi-line flow list")
			}
			return splice(a, z, flowList(list)), nil
		}
		// Block list: replace the item lines, keeping the dash indent.
		first, last := val.Content[0].Line, lastLine(val)
		ind := strings.Repeat(" ", val.Column-1)
		if len(list) == 0 {
			a := t.off(key.Line, key.Column)
			ke, _ := t.scalarEnd(a, key)
			colon := ke + bytes.IndexByte(t.b[ke:], ':') + 1
			out := splice(t.start[first-1], t.afterBlock(last, val.Column-2), "")
			return append(append(append([]byte{}, out[:colon]...), " []"...), out[colon:]...), nil
		}
		var b strings.Builder
		for _, s := range list {
			r, err := render(s, 0)
			if err != nil {
				return nil, err
			}
			b.WriteString(ind + "- " + r + "\n")
		}
		end := t.lineEnd(last) + 1
		if end > len(t.b) {
			end = len(t.b)
			b.WriteString("")
		}
		return splice(t.start[first-1], end, b.String()), nil
	}
	if val.Kind != yaml.ScalarNode {
		return nil, unsupported(e.Key, "the current value is not a scalar")
	}
	if val.Style&(yaml.LiteralStyle|yaml.FoldedStyle) != 0 {
		return nil, unsupported(e.Key, "a multi-line scalar")
	}
	a := t.off(val.Line, val.Column)
	if val.Tag == "!!null" && val.Value == "" { // `key:` with no value: insert after the colon
		ke, _ := t.scalarEnd(t.off(key.Line, key.Column), key)
		colon := ke + bytes.IndexByte(t.b[ke:], ':') + 1
		r, err := render(e.Value, 0)
		if err != nil {
			return nil, err
		}
		return splice(colon, colon, " "+r), nil
	}
	z, ok := t.scalarEnd(a, val)
	if !ok || !spanOK(string(t.b[a:z]), val) {
		return nil, unsupported(e.Key, "a multi-line or unusual scalar")
	}
	r, err := render(e.Value, val.Style)
	if err != nil {
		return nil, err
	}
	return splice(a, z, r), nil
}

func flowList(l []string) string {
	parts := make([]string, len(l))
	for i, s := range l {
		parts[i], _ = render(s, yaml.DoubleQuotedStyle)
		if plainOK(s) && !strings.ContainsAny(s, ",[]{}") {
			parts[i] = s
		}
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

// plainOK reports whether s reads back as the same string when written plain.
func plainOK(s string) bool {
	if s == "" || strings.TrimSpace(s) != s || strings.ContainsAny(s, "\n\r\t#") || strings.Contains(s, ": ") {
		return false
	}
	var v struct{ K any }
	if yaml.Unmarshal([]byte("k: "+s), &v) != nil {
		return false
	}
	str, ok := v.K.(string)
	return ok && str == s
}

// render writes a scalar keeping style when it can: plain if safe, else double-quoted.
func render(v any, style yaml.Style) (string, error) {
	switch t := v.(type) {
	case int64:
		return strconv.FormatInt(t, 10), nil
	case bool:
		return strconv.FormatBool(t), nil
	case []string:
		return flowList(t), nil
	case string:
		if style == yaml.SingleQuotedStyle && !strings.ContainsAny(t, "\n\r") {
			return "'" + strings.ReplaceAll(t, "'", "''") + "'", nil
		}
		if style != yaml.DoubleQuotedStyle && plainOK(t) {
			return t, nil
		}
		var b bytes.Buffer
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(t); err != nil {
			return "", err
		}
		return strings.TrimSuffix(b.String(), "\n"), nil
	}
	return "", fmt.Errorf("config: cannot render %T", v)
}

package worker

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"regexp"
	"sort"
	"strings"
)

// secretKey matches the parent key of a string leaf whose value is a credential. Redact on a bare
// leaf cannot see the key, so the key decides for a long value.
var secretKey = regexp.MustCompile(`(?i)^(password|passwd|secret|token|api[_-]?key|authorization)$`)

// secretKeyMin is the length from which a value under a secretKey is replaced whole.
const secretKeyMin = 32

// redactedMarker is what Redact writes in place of a secret.
const redactedMarker = "[REDACTED]"

// maxAssembled caps the text assembled for one message; past it the text is flushed (redacted) and
// assembly restarts, so a runaway stream cannot grow memory without bound.
const maxAssembled = 4 << 20

// projectKeys are the JSON keys whose string leaves are readable text for worker.log.
var projectKeys = map[string]bool{
	"text": true, "message": true, "error": true, "errorMessage": true, "response": true, "result": true,
	"content": true, "output": true, "reason": true, "summary": true, "stderr": true, "stdout": true,
	"command": true, "name": true, "toolName": true,
}

// repeatTypes are events that repeat messages already seen in message_end: not projected twice.
var repeatTypes = map[string]bool{"turn_end": true, "agent_end": true}

// redactLeaf is the redaction of one string leaf: private-key blocks first (a decoded multi-line
// PEM loses its body and END line), then the secret patterns; a long value under a credential key
// is replaced whole.
func redactLeaf(key, s string) string {
	if secretKey.MatchString(key) && len(s) >= secretKeyMin {
		return redactedMarker
	}
	return redactLogLine(StripPrivateKeys(s))
}

// redactJSON redacts every string leaf of v in place of a copy, carrying the leaf's parent object
// key (array elements inherit their array's key).
func redactJSON(key string, v any) any {
	switch x := v.(type) {
	case string:
		return redactLeaf(key, x)
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = redactJSON(key, e)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = redactJSON(k, e)
		}
		return out
	default:
		return v
	}
}

// deltaText reports whether ev is a streaming delta event and, when it is, the text it carries and
// the message it belongs to. A delta is never persisted: only the text assembled from many is.
func deltaText(ev any) (text, msg string, isDelta bool) {
	m, ok := ev.(map[string]any)
	if !ok {
		return "", "", false
	}
	msg = messageID(m)
	if t, _ := m["type"].(string); t == "message_update" {
		if ae, ok := m["assistantMessageEvent"].(map[string]any); ok {
			if at, _ := ae["type"].(string); at == "text_delta" {
				text, _ = ae["delta"].(string)
			}
		}
		return text, msg, true
	}
	if s, ok := findKey(m, "text_delta", 2); ok {
		return s, msg, true
	}
	return "", "", false
}

// messageID is the id a delta event names its message by ("" = the one anonymous message).
func messageID(m map[string]any) string {
	for _, k := range []string{"message_id", "messageId", "step_id", "stepId", "step", "id", "index"} {
		switch v := m[k].(type) {
		case string:
			return v
		case json.Number:
			return v.String()
		}
	}
	return ""
}

// findKey looks for a string value under key in m, descending through objects up to depth levels.
func findKey(m map[string]any, key string, depth int) (string, bool) {
	if s, ok := m[key].(string); ok {
		return s, true
	}
	if depth == 0 {
		return "", false
	}
	for _, v := range m {
		if c, ok := v.(map[string]any); ok {
			if s, ok := findKey(c, key, depth-1); ok {
				return s, true
			}
		}
	}
	return "", false
}

// projectText collects the readable string leaves of a redacted event, in key order of the
// document walk (maps are visited in sorted key order for a stable log).
func projectText(key string, v any, out *[]string) {
	switch x := v.(type) {
	case string:
		if projectKeys[key] && strings.TrimSpace(x) != "" {
			*out = append(*out, x)
		}
	case []any:
		for _, e := range x {
			projectText(key, e, out)
		}
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			projectText(k, x[k], out)
		}
	}
}

// userMessage reports a pi user message event: it repeats the prompt, so it is not projected.
func userMessage(m map[string]any) bool {
	msg, ok := m["message"].(map[string]any)
	if !ok {
		return false
	}
	r, _ := msg["role"].(string)
	return r == "user"
}

// ndjsonPump reads a harness's NDJSON stdout. Every line is parsed in memory first and nothing
// raw is persisted: each string leaf is redacted, completed non-delta events are re-encoded as
// valid JSON to stream, and readable text (assembled from deltas, then redacted as a whole, so a
// key split across deltas is caught) goes to the worker log. A line that is not JSON goes through
// the text pump's line redaction into the log.
func ndjsonPump(r io.Reader, w *lockedWriter, stream io.Writer, done func()) {
	defer done()
	br := bufio.NewReaderSize(r, 64*1024)
	asm := newAssembler(w)
	inPEM := false // for non-JSON lines only; never carried across a JSON line
	for {
		s, err := br.ReadString('\n')
		line := strings.TrimRight(s, "\r\n")
		if strings.TrimSpace(line) != "" {
			var ev any
			dec := json.NewDecoder(strings.NewReader(line))
			dec.UseNumber()
			if jerr := dec.Decode(&ev); jerr == nil && !dec.More() {
				inPEM = false
				handleEvent(ev, w, stream, asm)
			} else {
				asm.flush()
				inPEM = textLine(s, w, inPEM)
			}
		}
		if err != nil {
			asm.flush()
			return
		}
	}
}

// textLine is one iteration of pump for a line that is not JSON.
func textLine(s string, w *lockedWriter, inPEM bool) bool {
	open := armorMatching(s, pumpBegin, pumpEnd).inAfter(inPEM)
	nl := ""
	if strings.HasSuffix(s, "\n") {
		nl = "\n"
	}
	if inPEM {
		w.line("[REDACTED]" + nl)
	} else {
		w.line(s)
	}
	return open
}

func handleEvent(ev any, w *lockedWriter, stream io.Writer, asm *assembler) {
	if text, msg, isDelta := deltaText(ev); isDelta {
		asm.add(msg, text)
		return
	}
	asm.flush() // a completed event ends the messages assembled so far
	red := redactJSON("", ev)
	if b, err := encodeJSON(red); err == nil {
		_, _ = stream.Write(append(b, '\n'))
	}
	m, _ := red.(map[string]any)
	if t, _ := m["type"].(string); repeatTypes[t] || userMessage(m) {
		return
	}
	var parts []string
	projectText("", red, &parts)
	if len(parts) == 0 {
		return
	}
	label, _ := m["type"].(string)
	text := strings.Join(parts, "\n")
	if label != "" {
		text = label + ": " + text
	}
	w.line(text + "\n")
}

// encodeJSON is json.Marshal without HTML escaping, on one line.
func encodeJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// assembler joins the text deltas of each message and writes the redacted whole to the log.
type assembler struct {
	w     *lockedWriter
	order []string
	text  map[string]*strings.Builder
}

func newAssembler(w *lockedWriter) *assembler {
	return &assembler{w: w, text: map[string]*strings.Builder{}}
}

func (a *assembler) add(msg, s string) {
	b, ok := a.text[msg]
	if !ok {
		b = &strings.Builder{}
		a.text[msg] = b
		a.order = append(a.order, msg)
	}
	b.WriteString(s)
	if b.Len() > maxAssembled {
		a.flushOne(msg)
	}
}

func (a *assembler) flushOne(msg string) {
	b := a.text[msg]
	if b == nil {
		return
	}
	delete(a.text, msg)
	for i, m := range a.order {
		if m == msg {
			a.order = append(a.order[:i], a.order[i+1:]...)
			break
		}
	}
	t := redactLeaf("", b.String())
	if strings.TrimSpace(t) == "" {
		return
	}
	if !strings.HasSuffix(t, "\n") {
		t += "\n"
	}
	a.w.line(t)
}

func (a *assembler) flush() {
	for len(a.order) > 0 {
		a.flushOne(a.order[0])
	}
}

package worker

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// runNDJSON runs a shell script that prints stdout (and stderr) with Spec.NDJSON set.
func runNDJSON(t *testing.T, stdout, stderr string) (log, stream string) {
	t.Helper()
	skipWindows(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "out"), []byte(stdout), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "err"), []byte(stderr), 0o600); err != nil {
		t.Fatal(err)
	}
	var l, s bytes.Buffer
	_, err := Run(context.Background(), Spec{Shell: "cat out; cat err >&2", Dir: dir, Env: []string{"PATH=/bin:/usr/bin"},
		Log: &l, Stream: &s, NDJSON: true, Timeout: 10 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	return l.String(), s.String()
}

func validJSONLines(t *testing.T, s string) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, l := range strings.Split(strings.TrimRight(s, "\n"), "\n") {
		if l == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("stream line is not valid JSON: %v: %q", err, l)
		}
		out = append(out, m)
	}
	return out
}

const pemBody = "MIIEowIBAAKCAQEAsecretbodyline1\\nZm9vYmFyc2VjcmV0Ym9keTI="

func TestNDJSONDeltaSplitPEMNeverLeaks(t *testing.T) {
	in := `{"type":"init"}
{"type":"step_update","text_delta":"here: -----BEG"}
{"type":"step_update","text_delta":"IN RSA PRIVATE KEY-----\n` + pemBody + `\n-----END RSA PRIVATE"}
{"type":"step_update","text_delta":" KEY-----\nafter"}
{"type":"result","result":{"response":"done","usage":{"input_tokens":1,"output_tokens":2}}}
`
	log, stream := runNDJSON(t, in, "")
	for _, bad := range []string{"BEGIN", "BEG", "secretbody", "Zm9vYmFy", "END RSA", "PRIVATE KEY-----"} {
		if strings.Contains(log, bad) || strings.Contains(stream, bad) {
			t.Fatalf("%q leaked:\nlog=%q\nstream=%q", bad, log, stream)
		}
	}
	if !strings.Contains(log, "[REDACTED PRIVATE KEY]") || !strings.Contains(log, "done") {
		t.Fatalf("log = %q", log)
	}
	for _, m := range validJSONLines(t, stream) {
		if m["type"] == "step_update" {
			t.Fatalf("delta event persisted: %v", m)
		}
	}
}

func TestNDJSONResultPEMRedactedAndUsageKept(t *testing.T) {
	in := `{"type":"result","result":{"response":"key:\n-----BEGIN RSA PRIVATE KEY-----\n` + pemBody + `\n-----END RSA PRIVATE KEY-----\nthanks","usage":{"input_tokens":300,"output_tokens":30,"thinking_tokens":12,"cache_read_tokens":110}}}
`
	log, stream := runNDJSON(t, in, "")
	for _, bad := range []string{"BEGIN", "secretbody", "END RSA", "Zm9vYmFy"} {
		if strings.Contains(log, bad) || strings.Contains(stream, bad) {
			t.Fatalf("%q leaked:\nlog=%q\nstream=%q", bad, log, stream)
		}
	}
	evs := validJSONLines(t, stream)
	if len(evs) != 1 {
		t.Fatalf("stream = %q", stream)
	}
	res := evs[0]["result"].(map[string]any)
	u := res["usage"].(map[string]any)
	if u["input_tokens"] != float64(300) || u["thinking_tokens"] != float64(12) {
		t.Fatalf("usage lost: %v", res)
	}
	if r := res["response"].(string); !strings.Contains(r, "[REDACTED PRIVATE KEY]") || !strings.Contains(r, "thanks") {
		t.Fatalf("response = %q", r)
	}
	if !strings.Contains(log, "thanks") {
		t.Fatalf("log = %q", log)
	}
}

func TestNDJSONPEMStateNotCarriedAcrossLines(t *testing.T) {
	// A text line opens a block and never closes it; a JSON line after it is still parsed and kept.
	in := "-----BEGIN PRIVATE KEY-----\nbodyline\n" + `{"type":"result","result":{"response":"ok","usage":{"input_tokens":1}}}` + "\n"
	log, stream := runNDJSON(t, in, "")
	if strings.Contains(log, "BEGIN") || strings.Contains(log, "bodyline") {
		t.Fatalf("log = %q", log)
	}
	if evs := validJSONLines(t, stream); len(evs) != 1 {
		t.Fatalf("stream = %q", stream)
	}
}

func TestNDJSONSecretKVJSONForms(t *testing.T) {
	tok := strings.Repeat("a1B2", 10) // 40 chars
	in := `{"type":"tool","output":"TOKEN: \"` + tok + `\" and {\"password\":\"` + tok + `\",\"api_key\":\"` + tok + `\"}"}` + "\n"
	log, stream := runNDJSON(t, in, "")
	if strings.Contains(log, tok) || strings.Contains(stream, tok) {
		t.Fatalf("secret leaked:\nlog=%q\nstream=%q", log, stream)
	}
	validJSONLines(t, stream)
}

func TestSecretKVEscapedAndJSONFields(t *testing.T) {
	tok := strings.Repeat("x9Z", 12)
	for _, in := range []string{
		`TOKEN: \"` + tok + `\"`,
		`{"password":"` + tok + `"}`,
		`{"token":"` + tok + `"}`,
		`{"api_key":"` + tok + `"}`,
		`API_KEY=` + tok,
	} {
		if got := Redact(in); strings.Contains(got, tok) || !strings.Contains(got, "[REDACTED]") {
			t.Errorf("Redact(%q) = %q", in, got)
		}
	}
	if got := Redact(`{"name":"` + tok + `"}`); !strings.Contains(got, tok) {
		t.Errorf("unrelated key redacted: %q", got)
	}
}

func TestNDJSONLeafKeyContext(t *testing.T) {
	val := strings.Repeat("Qw3r", 9) // 36 chars, no TOKEN: text, so only the key can catch it
	in := `{"type":"x","token":"` + val + `","api_key":"` + val + `","password":"` + val + `","note":"` + val + `","token2":{"authorization":"` + val + `"},"token3":"short"}` + "\n"
	_, stream := runNDJSON(t, in, "")
	m := validJSONLines(t, stream)[0]
	for _, k := range []string{"token", "api_key", "password"} {
		if m[k] != "[REDACTED]" {
			t.Errorf("%s = %v, want [REDACTED]", k, m[k])
		}
	}
	if m["token2"].(map[string]any)["authorization"] != "[REDACTED]" {
		t.Errorf("authorization = %v", m["token2"])
	}
	if m["note"] != val {
		t.Errorf("unrelated key changed: %v", m["note"])
	}
	if m["token3"] != "short" {
		t.Errorf("short value under token changed: %v", m["token3"])
	}
}

func TestNDJSONThrottleSignatureProjectsToLog(t *testing.T) {
	in := `{"type":"step_update","text_delta":"working"}
{"type":"error","error":{"message":"HTTP 429 Too Many Requests: rate limit exceeded, retry-after: 600"}}
{"type":"result","result":{"response":"quota exceeded"}}
`
	log, _ := runNDJSON(t, in, "stderr: resource_exhausted\n")
	for _, want := range []string{"working", "429 Too Many Requests", "quota exceeded", "resource_exhausted"} {
		if !strings.Contains(log, want) {
			t.Errorf("log lacks %q: %q", want, log)
		}
	}
}

func TestNDJSONStderrSeparateAndNonJSONFallsBack(t *testing.T) {
	log, stream := runNDJSON(t, "plain line ghp_abcdefghijklmnopqrstuvwxyz0123\n{\"type\":\"init\"}\n", "oops sk-abcdefghijklmnopqrstuvwx\n")
	if strings.Contains(log, "ghp_") || strings.Contains(log, "sk-abc") || !strings.Contains(log, "plain line") || !strings.Contains(log, "oops") {
		t.Fatalf("log = %q", log)
	}
	if evs := validJSONLines(t, stream); len(evs) != 1 || evs[0]["type"] != "init" {
		t.Fatalf("stream = %q", stream)
	}
}

func TestNDJSONLongLineSurvives(t *testing.T) {
	big := strings.Repeat("x", 300_000)
	in := `{"type":"result","result":{"response":"` + big + `","usage":{"input_tokens":7}}}` + "\n"
	_, stream := runNDJSON(t, in, strings.Repeat("e", 100_000)+"\n")
	evs := validJSONLines(t, stream)
	if len(evs) != 1 || evs[0]["result"].(map[string]any)["usage"].(map[string]any)["input_tokens"] != float64(7) {
		t.Fatalf("stream len %d", len(stream))
	}
}

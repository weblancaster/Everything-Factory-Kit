package usage

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestHermesFixtureParsesToGrandTotals(t *testing.T) {
	b, err := os.ReadFile("testdata/hermes.json")
	if err != nil {
		t.Fatal(err)
	}
	r, err := ParseHermes(b)
	if err != nil {
		t.Fatal(err)
	}
	want := Record{Model: "claude-sonnet-4", InputTokens: 1100, OutputTokens: 275, CacheReadTokens: 3030, CacheWriteTokens: 400, Source: SourceHarness}
	if r != want {
		t.Fatalf("got %+v want %+v", r, want)
	}
}

func TestHermesPrefersTotalCountersAndIgnoresUnknown(t *testing.T) {
	r, err := ParseHermes([]byte(`{"input_tokens":1,"output_tokens":1,"total_including_auxiliary":{"input_tokens":10,"output_tokens":4,"reasoning_tokens":1},"weird":{"x":1}}`))
	if err != nil || r.InputTokens != 10 || r.OutputTokens != 5 {
		t.Fatalf("%+v %v", r, err)
	}
}

func TestResultSelfIsResult(t *testing.T) {
	r, err := ParseResult(json.RawMessage(`{"input_tokens":5,"output_tokens":6,"cost_usd":99,"source":"self"}`))
	if err != nil || r.Source != SourceResult || r.InputTokens != 5 || r.OutputTokens != 6 {
		t.Fatalf("%+v %v", r, err)
	}
}

func TestPickPrecedence(t *testing.T) {
	h := []byte(`{"input_tokens":1,"output_tokens":2,"model":"m"}`)
	res := json.RawMessage(`{"input_tokens":7,"output_tokens":8,"source":"self"}`)
	if r := Pick(h, res); r.Source != SourceHarness || r.InputTokens != 1 {
		t.Fatalf("harness first: %+v", r)
	}
	if r := Pick(nil, res); r.Source != SourceResult || r.InputTokens != 7 {
		t.Fatalf("result second: %+v", r)
	}
	if r := Pick([]byte("not json"), res); r.Source != SourceResult {
		t.Fatalf("bad harness falls through: %+v", r)
	}
	if r := Pick(nil, nil); r.Source != SourceNone {
		t.Fatalf("none: %+v", r)
	}
	if r := Pick([]byte(`{"input_tokens":-1}`), nil); r.Source != SourceNone {
		t.Fatalf("negative rejected: %+v", r)
	}
}

func TestModelFreeTextDropped(t *testing.T) {
	r, _ := ParseHermes([]byte(`{"model":"SENTINEL secret prompt text"}`))
	if r.Model != "" {
		t.Fatalf("model kept: %q", r.Model)
	}
}

func openStream(t *testing.T, name string) *os.File {
	t.Helper()
	f, err := os.Open("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.Close() })
	return f
}

func TestParseStreamUsageAgyFoldsThinkingAndIgnoresStepUpdates(t *testing.T) {
	r, err := ParseStreamUsage("antigravity", openStream(t, "agy_stream.ndjson"))
	want := Record{InputTokens: 300, OutputTokens: 42, CacheReadTokens: 110, Source: SourceHarness}
	if err != nil || r != want {
		t.Fatalf("got %+v %v want %+v", r, err, want)
	}
}

func TestParseStreamUsagePiOneAssistantMessage(t *testing.T) {
	r, err := ParseStreamUsage("pi", openStream(t, "pi_stream.ndjson"))
	want := Record{Model: "claude-sonnet-4-5", InputTokens: 4, OutputTokens: 54, CacheReadTokens: 1190, CacheWriteTokens: 3951, Source: SourceHarness}
	if err != nil || r != want {
		t.Fatalf("got %+v %v want %+v", r, err, want)
	}
}

func TestParseStreamUsagePiSumsAssistantMessages(t *testing.T) {
	r, err := ParseStreamUsage("pi", openStream(t, "pi_stream_two.ndjson"))
	want := Record{Model: "claude-sonnet-4-6", InputTokens: 11, OutputTokens: 22, CacheReadTokens: 103, CacheWriteTokens: 204, Source: SourceHarness}
	if err != nil || r != want {
		t.Fatalf("got %+v %v want %+v", r, err, want)
	}
}

func TestParseStreamUsageNoUsageIsAnError(t *testing.T) {
	for _, c := range []struct{ id, in string }{
		{"pi", `{"type":"agent_start"}` + "\n" + `{"type":"message_end","message":{"role":"assistant"}}` + "\n"},
		{"pi", `{"type":"message_end","message":{"role":"assistant","usage":{"input":-1}}}` + "\n"},
		{"antigravity", `{"type":"step_update","usage":{"input_tokens":5}}` + "\n"},
		{"antigravity", ""},
		{"claude-code", `{"type":"result"}`},
	} {
		if r, err := ParseStreamUsage(c.id, strings.NewReader(c.in)); err == nil || r != (Record{}) {
			t.Errorf("%s %q: got %+v %v, want zero Record and an error", c.id, c.in, r, err)
		}
	}
}

package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/usage"
)

// A rate-limit signature inside an NDJSON error event reaches worker.log and starts the cooldown.
func TestNDJSONThrottleSignatureTriggersCooldown(t *testing.T) {
	versionSetup(t) // engineer: pi, model m/x -> key pi/m
	fixedClock(t, thNow)
	fakePi(t, `{"type":"agent_start"}`+"\n"+`{"type":"error","error":{"message":"HTTP 429 Too Many Requests, retry-after: 600"}}`, 1)
	queue(t, "t1")
	m := nextSettle(t)
	tk := boardNow(t).Tasks["t1"]
	if m["status"] != "queued" || tk.Status != board.StatusQueued || tk.LastError != "HARNESS_THROTTLED" {
		t.Fatalf("status %v task %+v", m["status"], tk)
	}
	if cd := boardNow(t).HarnessCooldowns["pi/m"]; cd.Consecutive != 1 || !cd.Until.Equal(thNow.Add(10*60*1e9)) {
		t.Fatalf("cooldown %+v", cd)
	}
}

func streamRunDir(t *testing.T, stream, result string) string {
	t.Helper()
	rd := t.TempDir()
	if stream != "" {
		if err := os.WriteFile(filepath.Join(rd, "stream.ndjson"), []byte(stream), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if result != "" {
		if err := os.WriteFile(filepath.Join(rd, "result.json"), []byte(result), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return rd
}

func TestBuildUsageStreamPrecedence(t *testing.T) {
	agy := `{"type":"result","result":{"usage":{"input_tokens":300,"output_tokens":30,"thinking_tokens":12,"cache_read_tokens":110}}}` + "\n"
	res := `{"usage":{"input_tokens":1,"output_tokens":2,"source":"self"}}`
	// stream > result.json
	d := buildUsage(streamRunDir(t, agy, res), "t1", "r1", "engineer", "gemini-3-pro", "antigravity")
	if d.UsageSource != usage.SourceHarness || d.InputTokens != 300 || d.OutputTokens != 42 || d.CacheReadTokens != 110 {
		t.Fatalf("stream: %+v", d)
	}
	// no stream: result.json
	d = buildUsage(streamRunDir(t, "", res), "t1", "r1", "engineer", "m", "antigravity")
	if d.UsageSource != usage.SourceResult || d.InputTokens != 1 {
		t.Fatalf("result: %+v", d)
	}
	// stream without usable usage: falls through to result.json
	d = buildUsage(streamRunDir(t, `{"type":"init"}`+"\n", res), "t1", "r1", "engineer", "m", "antigravity")
	if d.UsageSource != usage.SourceResult {
		t.Fatalf("unusable stream: %+v", d)
	}
	// a harness that does not stream never reads stream.ndjson
	d = buildUsage(streamRunDir(t, agy, ""), "t1", "r1", "engineer", "m", "claude-code")
	if d.UsageSource != usage.SourceNone || !strings.Contains(d.Model, "m") {
		t.Fatalf("text harness: %+v", d)
	}
}

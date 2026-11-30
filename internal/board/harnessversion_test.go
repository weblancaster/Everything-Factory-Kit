package board

import (
	"encoding/json"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func claimEv(seq uint64, harness, version string) eventlog.Event {
	return ev(seq, "claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}, Harness: harness, HarnessVersion: version})
}

func TestClaimedRecordsHarnessVersion(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	if err := Apply(&b, claimEv(1, "pi", "pi 1.5.2")); err != nil {
		t.Fatal(err)
	}
	if got := b.HarnessVersions["pi"]; got != "pi 1.5.2" {
		t.Fatalf("HarnessVersions = %v", b.HarnessVersions)
	}
}

// A log written before harness_version existed replays with no versions and no error, and a
// claim without a version never erases the last known one.
func TestLegacyClaimedReplay(t *testing.T) {
	b := boardWithTask(StatusQueued, 0)
	legacy := ev(1, "claimed", map[string]any{"task_id": "t1", "run_id": "r1", "harness": "pi", "model": "m"})
	if err := Apply(&b, legacy); err != nil {
		t.Fatal(err)
	}
	if len(b.HarnessVersions) != 0 {
		t.Fatalf("legacy claim set versions: %v", b.HarnessVersions)
	}
	if raw, _ := json.Marshal(b); json.Valid(raw) && containsKey(raw, "harness_versions") {
		t.Fatalf("empty map serialized: %s", raw)
	}
	b = boardWithTask(StatusQueued, 0)
	b.HarnessVersions = map[string]string{"pi": "1"}
	if err := Apply(&b, claimEv(1, "pi", "")); err != nil {
		t.Fatal(err)
	}
	if b.HarnessVersions["pi"] != "1" {
		t.Fatalf("empty version erased the last one: %v", b.HarnessVersions)
	}
}

func containsKey(raw []byte, k string) bool {
	var m map[string]json.RawMessage
	_ = json.Unmarshal(raw, &m)
	_, ok := m[k]
	return ok
}

func TestCloneHarnessVersionsIsolated(t *testing.T) {
	b := New()
	b.HarnessVersions = map[string]string{"pi": "1"}
	c := b.Clone()
	c.HarnessVersions["pi"] = "2"
	c.HarnessVersions["hermes"] = "x"
	if b.HarnessVersions["pi"] != "1" || len(b.HarnessVersions) != 1 {
		t.Fatalf("clone aliases the original: %v", b.HarnessVersions)
	}
	if New().Clone().HarnessVersions != nil {
		t.Fatal("clone of an empty board grew a map")
	}
}

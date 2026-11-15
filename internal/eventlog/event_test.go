package eventlog

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestNilDataOmitted(t *testing.T) {
	b, err := json.Marshal(Event{V: 3, Seq: 1, Type: "task_queued"})
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	if strings.Contains(s, `"data"`) || strings.Contains(s, "null") {
		t.Fatalf("got %s", s)
	}
}

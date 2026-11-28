package usage

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestParseHermesSessionCountsToolsAndSkills(t *testing.T) {
	b, err := os.ReadFile("testdata/hermes-session.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	a, err := ParseHermesSession(b)
	if err != nil {
		t.Fatal(err)
	}
	want := Activity{Tools: map[string]int{"terminal": 2, "skill_view": 4, "read_file": 2}, Skills: []string{"ship-it", "efk-plan", "efk-repo-dev"}, Source: SourceHermesSession}
	if !reflect.DeepEqual(a, want) {
		t.Fatalf("got %+v want %+v", a, want)
	}
	out, _ := json.Marshal(a)
	for _, bad := range []string{"SECRET-OUTPUT", "rm -rf", "bad name"} {
		if strings.Contains(string(out), bad) {
			t.Fatalf("%q leaked: %s", bad, out)
		}
	}
}

func TestParseHermesSessionPartialAndErrors(t *testing.T) {
	a, err := ParseHermesSession([]byte(`{"parent_session_id":"s-0","messages":[]}`))
	if err != nil || !a.Partial || a.Tools != nil || a.Skills != nil {
		t.Fatalf("continued session: %+v %v", a, err)
	}
	if _, err := ParseHermesSession([]byte("not json\n{\"x\":1}\n")); err == nil {
		t.Fatal("no session object must be an error")
	}
	var calls []string
	for i := 0; i <= maxTools; i++ { // 65 valid names t0…t64: one more than the cap
		calls = append(calls, fmt.Sprintf(`{"function":{"name":"t%d","arguments":"{}"}}`, i))
	}
	a, err = ParseHermesSession([]byte(`{"messages":[{"role":"assistant","tool_calls":[` + strings.Join(calls, ",") + `]}]}`))
	if err != nil || len(a.Tools) != maxTools || !a.Partial {
		t.Fatalf("cap: %d tools partial=%v err=%v", len(a.Tools), a.Partial, err)
	}
}

func TestReadActivityRevalidates(t *testing.T) {
	a, err := ReadActivity([]byte(`{"tools":{"terminal":3,"bad name":1,"zero":0},"skills":["ship-it","x; rm"],"source":"hermes-session","partial":true}`))
	if err != nil || !reflect.DeepEqual(a.Tools, map[string]int{"terminal": 3}) || !reflect.DeepEqual(a.Skills, []string{"ship-it"}) || !a.Partial {
		t.Fatalf("%+v %v", a, err)
	}
	if _, err := ReadActivity([]byte(`{"source":"other"}`)); err == nil {
		t.Fatal("unknown source must be refused")
	}
}

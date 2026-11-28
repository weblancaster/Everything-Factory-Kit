package usage

import (
	"fmt"
	"strings"
	"testing"
)

// skillViews builds an export line whose assistant message makes one skill_view call per name.
func skillViews(names ...string) []byte {
	var calls []string
	for _, n := range names {
		calls = append(calls, fmt.Sprintf(`{"function":{"name":"skill_view","arguments":"{\"name\":\"%s\"}"}}`, n))
	}
	return []byte(`{"messages":[{"role":"assistant","tool_calls":[` + strings.Join(calls, ",") + `]}]}`)
}

func TestParseHermesSessionCapsSkills(t *testing.T) {
	var names []string
	for i := 0; i <= maxSkills; i++ { // 33 valid names s0…s32: one more than the cap
		names = append(names, fmt.Sprintf("s%d", i))
	}
	a, err := ParseHermesSession(skillViews(names...))
	if err != nil || len(a.Skills) != maxSkills || !a.Partial || a.Skills[0] != "s0" || a.Skills[maxSkills-1] != fmt.Sprintf("s%d", maxSkills-1) {
		t.Fatalf("cap: %d skills partial=%v err=%v", len(a.Skills), a.Partial, err)
	}
	if a.Tools["skill_view"] != maxSkills+1 {
		t.Fatalf("every skill_view call still counts as a tool call: %v", a.Tools)
	}
	at32, err := ParseHermesSession(skillViews(names[:maxSkills]...))
	if err != nil || len(at32.Skills) != maxSkills || at32.Partial {
		t.Fatalf("exactly the cap is not partial: %d partial=%v err=%v", len(at32.Skills), at32.Partial, err)
	}
}

func TestReadActivityCapsWhatItKeeps(t *testing.T) {
	var tools, skills []string
	for i := 0; i <= maxTools; i++ {
		tools = append(tools, fmt.Sprintf(`"t%d":1`, i))
	}
	for i := 0; i <= maxSkills; i++ {
		skills = append(skills, fmt.Sprintf(`"s%d"`, i))
	}
	a, err := ReadActivity([]byte(`{"tools":{` + strings.Join(tools, ",") + `},"skills":[` + strings.Join(skills, ",") + `],"source":"hermes-session"}`))
	if err != nil || len(a.Tools) != maxTools || len(a.Skills) != maxSkills {
		t.Fatalf("a forged file is capped like a parsed one: %d tools %d skills %v", len(a.Tools), len(a.Skills), err)
	}
}

func TestReadActivityKeepsPartial(t *testing.T) {
	a, err := ReadActivity([]byte(`{"tools":{"terminal":1},"source":"hermes-session","partial":true}`))
	if err != nil || !a.Partial || a.Tools["terminal"] != 1 {
		t.Fatalf("%+v %v", a, err)
	}
}

func TestParseHermesSessionTakesTheSkillFolderOfASkillMD(t *testing.T) {
	read := func(p string) []byte {
		return []byte(fmt.Sprintf(`{"messages":[{"role":"assistant","tool_calls":[{"function":{"name":"read_file","arguments":"{\"path\":\"%s\"}"}}]}]}`, p))
	}
	for path, want := range map[string]string{
		"/f/runs/r1/skills/efk-plan/SKILL.md": "efk-plan",
		"skills/ship-it/SKILL.md":             "ship-it",
		"/f/notes/README.md":                  "", // only a SKILL.md names a skill
		"/f/skills/x/SKILL.md.bak":            "",
		"SKILL.md":                            "", // the folder is "." which is not a name
		"/f/skills/bad name/SKILL.md":         "",
	} {
		a, err := ParseHermesSession(read(path))
		if err != nil || a.Tools["read_file"] != 1 {
			t.Fatalf("%s: %+v %v", path, a, err)
		}
		got := ""
		if len(a.Skills) == 1 {
			got = a.Skills[0]
		}
		if got != want || (want == "" && len(a.Skills) != 0) {
			t.Errorf("%s: skills %v, want %q", path, a.Skills, want)
		}
	}
}

func TestParseHermesSessionCountsAssistantToolCallsOnly(t *testing.T) {
	call := `[{"function":{"name":"terminal","arguments":"{}"}}]`
	a, err := ParseHermesSession([]byte(`{"messages":[{"role":"user","tool_calls":` + call + `},{"role":"tool","tool_calls":` + call + `},{"role":"assistant","tool_calls":` + call + `}]}`))
	if err != nil || a.Tools["terminal"] != 1 {
		t.Fatalf("only the assistant's call counts: %+v %v", a, err)
	}
}

// ReadActivity re-validates a file the worker could have rewritten, to the same contract as the parser:
// a cap that drops a valid name marks the record partial, and skills are unique in first-use order.
func TestReadActivityMarksPartialWhenACapDropsAName(t *testing.T) {
	names := func(prefix string, n int) string {
		var out []string
		for i := 0; i < n; i++ {
			out = append(out, fmt.Sprintf(`%q`, fmt.Sprintf("%s%d", prefix, i)))
		}
		return strings.Join(out, ",")
	}
	tools := func(n int) string {
		var out []string
		for i := 0; i < n; i++ {
			out = append(out, fmt.Sprintf(`"t%d":1`, i))
		}
		return strings.Join(out, ",")
	}
	for name, c := range map[string]struct {
		json    string
		partial bool
	}{
		"exactly the tool and skill caps": {`{"tools":{` + tools(maxTools) + `},"skills":[` + names("s", maxSkills) + `],"source":"hermes-session"}`, false},
		"one tool over the cap":           {`{"tools":{` + tools(maxTools+1) + `},"source":"hermes-session"}`, true},
		"one skill over the cap":          {`{"skills":[` + names("s", maxSkills+1) + `],"source":"hermes-session"}`, true},
		"an invalid name is not a drop":   {`{"tools":{"bad name":1,"terminal":1},"skills":["x; rm"],"source":"hermes-session"}`, false},
		"a duplicate skill is not a drop": {`{"skills":["a","a"],"source":"hermes-session"}`, false},
	} {
		a, err := ReadActivity([]byte(c.json))
		if err != nil || a.Partial != c.partial {
			t.Errorf("%s: partial=%v want %v (err %v)", name, a.Partial, c.partial, err)
		}
	}
}

func TestReadActivityKeepsSkillsUniqueInFirstUseOrder(t *testing.T) {
	a, err := ReadActivity([]byte(`{"skills":["ship-it","ship-it","efk-plan","ship-it","efk-plan","x; rm","last"],"source":"hermes-session"}`))
	if err != nil || strings.Join(a.Skills, ",") != "ship-it,efk-plan,last" {
		t.Fatalf("%v %v", a.Skills, err)
	}
}

package improve

import (
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
)

func TestParseSpecRefusesSafetyKeys(t *testing.T) {
	for _, k := range []string{"model", "harness", "effects", "gates", "approvals", "checks", "stage", "env_allow", "command"} {
		if _, err := ParseSpec([]byte(`{"role":"engineer","prompt":"p","` + k + `":"x"}`)); err == nil || !strings.Contains(err.Error(), "IMPROVE_SPEC_INVALID") {
			t.Fatalf("%s: %v", k, err)
		}
	}
	if _, err := ParseSpec([]byte(`{"role":"engineer"}`)); err == nil {
		t.Fatal("empty spec accepted")
	}
	s, err := ParseSpec([]byte(`{"role":"engineer","prompt":" Write tests first. ","skills":["go-test"]}`))
	if err != nil || s.RoleBody() != "Write tests first.\n\nSkills: go-test" {
		t.Fatal(s.RoleBody(), err)
	}
}

func TestDecide(t *testing.T) {
	cases := []struct {
		c    board.Candidate
		want bool
	}{
		{board.Candidate{Wins: 3}, true},
		{board.Candidate{Wins: 2}, false},
		{board.Candidate{Wins: 3, Losses: 3}, false},
		{board.Candidate{Wins: 4, Losses: 1, FailsCand: 2, FailsIncumb: 1}, false},
		{board.Candidate{Wins: 4, Losses: 1, FailsCand: 1, FailsIncumb: 1}, true},
	}
	for i, c := range cases {
		if v := Decide(c.c, 3); v.Promote != c.want {
			t.Fatalf("%d: %+v", i, v)
		}
	}
}

func TestSwapIsDeterministicAndMixed(t *testing.T) {
	seen := map[bool]bool{}
	for _, task := range []string{"a", "b", "c", "d", "e", "f", "g", "h"} {
		if Swap("c1", task) != Swap("c1", task) {
			t.Fatal("not deterministic")
		}
		seen[Swap("c1", task)] = true
	}
	if len(seen) != 2 {
		t.Fatal("candidate always on the same side")
	}
}

func TestRepeats(t *testing.T) {
	b := board.New()
	b.Tasks["x"] = &board.Task{Status: board.StatusBlockedHuman, LastError: "NO_RESULT"}
	b.Tasks["y"] = &board.Task{Status: board.StatusBlockedHuman, LastError: "NO_RESULT"}
	b.Tasks["z"] = &board.Task{Status: board.StatusBlockedHuman, LastError: "OTHER"}
	r := Repeats(b)
	if len(r) != 1 || r[0].Reason != "NO_RESULT" || strings.Join(r[0].Tasks, ",") != "x,y" {
		t.Fatalf("%+v", r)
	}
	b.Candidates[QuestionID("NO_RESULT")] = &board.Candidate{}
	if len(Repeats(b)) != 0 {
		t.Fatal("re-proposed")
	}
}

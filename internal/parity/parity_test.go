// Package parity checks that importing a v2 log and replaying it with the Go reducer derives the
// same task and plan statuses as the TS (v2) reducer. Expected JSON comes from
// scripts/parity-expected.sh (bun, temp copies). The dogfood log is not in git: set
// EFK_PARITY_DOGFOOD=<path to a COPY of .factory/events.jsonl>; bun on PATH computes its expectation.
package parity

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/importv2"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

type taskState struct {
	Status    string `json:"status"`
	Attempt   int    `json:"attempt"`
	LastError string `json:"last_error"`
}

type planState struct {
	Status string `json:"status"` // approved iff the latest revision is the approved one
	SHA256 string `json:"sha256"`
}

type statuses struct {
	Tasks map[string]taskState `json:"tasks"`
	Plans map[string]planState `json:"plans"`
}

func goStatuses(t *testing.T, log string) statuses {
	t.Helper()
	src := t.TempDir()
	body, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "events.jsonl"), body, 0o444); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(t.TempDir(), "v3")
	ctx := context.Background()
	if _, err := importv2.Run(ctx, importv2.Options{From: src, To: dst}); err != nil {
		t.Fatal(err)
	}
	s := store.Open(dst, store.Options{VerifySnapshot: true})
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return fromBoard(b)
}

func fromBoard(b board.Board) statuses {
	out := statuses{Tasks: map[string]taskState{}, Plans: map[string]planState{}}
	for id, tk := range b.Tasks {
		out.Tasks[id] = taskState{Status: tk.Status, Attempt: tk.Attempt, LastError: tk.LastError}
	}
	for id, p := range b.Plans {
		st := "draft"
		if p.Status == "approved" {
			st = "approved"
		}
		out.Plans[id] = planState{Status: st, SHA256: p.PlanSHA256}
	}
	return out
}

// diff lists every difference between want (TS) and got (Go), in both directions.
func diff(want, got statuses) []string {
	var d []string
	for id, w := range want.Tasks {
		if g, ok := got.Tasks[id]; !ok {
			d = append(d, fmt.Sprintf("task %s only in ts", id))
		} else if g != w {
			d = append(d, fmt.Sprintf("task %s: ts=%+v go=%+v", id, w, g))
		}
	}
	for id := range got.Tasks {
		if _, ok := want.Tasks[id]; !ok {
			d = append(d, fmt.Sprintf("task %s only in go", id))
		}
	}
	for id, w := range want.Plans {
		if g, ok := got.Plans[id]; !ok {
			d = append(d, fmt.Sprintf("plan %s only in ts", id))
		} else if g != w {
			d = append(d, fmt.Sprintf("plan %s: ts=%+v go=%+v", id, w, g))
		}
	}
	for id := range got.Plans {
		if _, ok := want.Plans[id]; !ok {
			d = append(d, fmt.Sprintf("plan %s only in go", id))
		}
	}
	return d
}

func compare(t *testing.T, want, got statuses) {
	t.Helper()
	for _, l := range diff(want, got) {
		t.Error(l)
	}
	if !reflect.DeepEqual(want, got) {
		t.Errorf("parity mismatch:\nts=%+v\ngo=%+v", want, got)
	}
}

func TestCompareCatchesEveryDirection(t *testing.T) {
	base := statuses{Tasks: map[string]taskState{"t": {Status: "queued"}}, Plans: map[string]planState{"p": {Status: "draft", SHA256: "a"}}}
	cases := map[string]func(s *statuses){
		"plan only in go": func(s *statuses) { s.Plans["q"] = planState{Status: "draft"} },
		"task only in go": func(s *statuses) { s.Tasks["u"] = taskState{Status: "queued"} },
		"plan sha":        func(s *statuses) { s.Plans["p"] = planState{Status: "draft", SHA256: "b"} },
		"attempt":         func(s *statuses) { s.Tasks["t"] = taskState{Status: "queued", Attempt: 2} },
		"last_error":      func(s *statuses) { s.Tasks["t"] = taskState{Status: "queued", LastError: "X"} },
	}
	for name, mut := range cases {
		got := statuses{Tasks: map[string]taskState{}, Plans: map[string]planState{}}
		for k, v := range base.Tasks {
			got.Tasks[k] = v
		}
		for k, v := range base.Plans {
			got.Plans[k] = v
		}
		mut(&got)
		if len(diff(base, got)) == 0 || reflect.DeepEqual(base, got) {
			t.Errorf("%s: not detected", name)
		}
	}
}

var fixtureCases = map[string]string{
	"v1-events":       "../../test/fixtures/v1/events.jsonl",
	"watch-fail-loop": "../../test/fixtures/watch/fail-loop.events.jsonl",
	"watch-s1s2":      "../../test/fixtures/watch/s1s2.events.jsonl",
	"approve-revise":  "testdata/fixtures/approve-revise.events.jsonl",
}

func TestFixtureParity(t *testing.T) {
	for name, log := range fixtureCases {
		t.Run(name, func(t *testing.T) {
			var want statuses
			b, err := os.ReadFile(filepath.Join("testdata", name+".expected.json"))
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(b, &want); err != nil {
				t.Fatal(err)
			}
			compare(t, want, goStatuses(t, log))
		})
	}
}

// TestExpectedFresh regenerates each expectation with bun (on a temp copy of the log) and
// fails if the committed testdata drifted from what the TS reducer says today.
func TestExpectedFresh(t *testing.T) {
	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Skip("bun not on PATH: committed expectations not re-derived")
	}
	for name, log := range fixtureCases {
		t.Run(name, func(t *testing.T) {
			body, err := os.ReadFile(log)
			if err != nil {
				t.Fatal(err)
			}
			cp := filepath.Join(t.TempDir(), "events.jsonl")
			if err := os.WriteFile(cp, body, 0o444); err != nil {
				t.Fatal(err)
			}
			fresh, err := exec.Command(bun, "../../scripts/parity-expected.ts", cp).Output()
			if err != nil {
				t.Fatal(err)
			}
			committed, err := os.ReadFile(filepath.Join("testdata", name+".expected.json"))
			if err != nil {
				t.Fatal(err)
			}
			if string(fresh) != string(committed) {
				t.Errorf("testdata/%s.expected.json is stale; run scripts/parity-expected.sh\nfresh:\n%s", name, fresh)
			}
		})
	}
}

func TestDogfoodParity(t *testing.T) {
	log := os.Getenv("EFK_PARITY_DOGFOOD")
	if log == "" {
		t.Skip("set EFK_PARITY_DOGFOOD to a copy of a v2 .factory/events.jsonl")
	}
	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Skip("bun not on PATH")
	}
	cp := filepath.Join(t.TempDir(), "events.jsonl")
	body, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cp, body, 0o444); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(bun, "../../scripts/parity-expected.ts", cp).Output()
	if err != nil {
		t.Fatal(err)
	}
	var want statuses
	if err := json.Unmarshal(out, &want); err != nil {
		t.Fatal(err)
	}
	got := goStatuses(t, cp)
	compare(t, want, got)
	t.Logf("dogfood: %d tasks, %d plans compared", len(want.Tasks), len(want.Plans))
}

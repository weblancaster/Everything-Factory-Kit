// Package parity checks that importing a v2 log and replaying it with the Go reducer derives the
// same task and plan statuses as the TS (v2) reducer. Expected JSON comes from
// scripts/parity-expected.sh (bun, temp copies). The dogfood log is not in git: set
// EFK_PARITY_DOGFOOD=<path to a COPY of .factory/events.jsonl>; bun on PATH computes its expectation.
package parity

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/importv2"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

type statuses struct {
	Tasks map[string]string `json:"tasks"`
	Plans map[string]string `json:"plans"`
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
	out := statuses{Tasks: map[string]string{}, Plans: map[string]string{}}
	for id, tk := range b.Tasks {
		out.Tasks[id] = tk.Status
	}
	for id, p := range b.Plans {
		st := "draft"
		if p.Status == "approved" {
			st = "approved"
		}
		out.Plans[id] = st
	}
	return out
}

func compare(t *testing.T, want, got statuses) {
	t.Helper()
	if !reflect.DeepEqual(want.Tasks, got.Tasks) {
		for id, w := range want.Tasks {
			if got.Tasks[id] != w {
				t.Errorf("task %s: ts=%s go=%s", id, w, got.Tasks[id])
			}
		}
		for id := range got.Tasks {
			if _, ok := want.Tasks[id]; !ok {
				t.Errorf("task %s only in go", id)
			}
		}
	}
	if !reflect.DeepEqual(want.Plans, got.Plans) {
		for id, w := range want.Plans {
			if got.Plans[id] != w {
				t.Errorf("plan %s: ts=%s go=%s", id, w, got.Plans[id])
			}
		}
	}
}

func TestFixtureParity(t *testing.T) {
	cases := map[string]string{
		"v1-events":       "../../test/fixtures/v1/events.jsonl",
		"watch-fail-loop": "../../test/fixtures/watch/fail-loop.events.jsonl",
		"watch-s1s2":      "../../test/fixtures/watch/s1s2.events.jsonl",
	}
	for name, log := range cases {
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

package cli

import (
	"context"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

func depBoard(statuses map[string]string, bases map[string]string, deps ...string) (board.Board, *board.Task) {
	b := board.Board{Tasks: map[string]*board.Task{}}
	for id, st := range statuses {
		b.Tasks[id] = &board.Task{TaskID: id, Status: st, ReleasedBase: bases[id]}
	}
	t := &board.Task{TaskID: "p.c", Status: board.StatusQueued, DependsOn: deps}
	b.Tasks["p.c"] = t
	return b, t
}

func TestUnmetAndCancelledDeps(t *testing.T) {
	b, c := depBoard(map[string]string{"p.a": board.StatusReleased, "p.b": board.StatusVerifiedPass}, nil, "p.a", "p.b", "p.gone")
	if got := strings.Join(unmetDeps(b, c), ","); got != "p.b,p.gone" {
		t.Fatal(got)
	}
	b.Tasks["p.b"].Status = board.StatusCancelled
	if cancelledDep(b, c) != "p.b" {
		t.Fatal("cancelled not found")
	}
}

func TestDependencyBase(t *testing.T) {
	st := map[string]string{"p.a": board.StatusReleased, "p.b": board.StatusReleased}
	b, c := depBoard(st, map[string]string{"p.a": "dev", "p.b": "dev"}, "p.a", "p.b")
	if got, err := dependencyBase(b, c, []string{"main", "dev"}); err != nil || got != "dev" {
		t.Fatal(got, err)
	}
	b, c = depBoard(st, map[string]string{"p.a": "dev", "p.b": "main"}, "p.a", "p.b")
	if _, err := dependencyBase(b, c, []string{"main", "dev"}); err == nil || !strings.Contains(err.Error(), "DEPENDENCY_BASE_MISMATCH") {
		t.Fatal(err)
	}
	b, c = depBoard(st, nil, "p.a")
	if got, err := dependencyBase(b, c, []string{"main"}); err != nil || got != "main" {
		t.Fatal(got, err)
	}
	if _, err := dependencyBase(b, c, []string{"main", "dev"}); err == nil || !strings.Contains(err.Error(), "DEPENDENCY_BASE_UNKNOWN") {
		t.Fatal(err)
	}
}

func queueDep(t *testing.T, id string, deps ...string) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: id, Role: "engineer", DependsOn: deps})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCancelBlocksDependentsAndUnblockRefused(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	queueDep(t, "p.b", "p.a")
	if c, _, e := run(t, nil, "cancel", "p.a"); c != 0 {
		t.Fatal(e)
	}
	if tk := task(t, "p.b"); tk.Status != board.StatusBlockedHuman || tk.LastError != "DEPENDENCY_CANCELLED" {
		t.Fatalf("%+v", tk)
	}
	if c, _, e := run(t, nil, "unblock", "p.b"); c == 0 || !strings.Contains(e, "DEPENDENCY_CANCELLED") {
		t.Fatalf("%d %s", c, e)
	}
}

func TestNextWontClaimUnmetDependency(t *testing.T) {
	workSetup(t, "")
	queue(t, "p.a")
	queueDep(t, "p.b", "p.a")
	b, err := store.Open(".factory", store.Options{}).Board(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got := oldestQueued(b, "engineer"); got == nil || got.TaskID != "p.a" {
		t.Fatalf("%+v", got)
	}
	b.Tasks["p.a"].Status = board.StatusClaimed
	if got := oldestQueued(b, "engineer"); got != nil {
		t.Fatalf("dependent claimable: %+v", got)
	}
	b.Tasks["p.a"].Status = board.StatusReleased
	if got := oldestQueued(b, "engineer"); got == nil || got.TaskID != "p.b" {
		t.Fatalf("%+v", got)
	}
}

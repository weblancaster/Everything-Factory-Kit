package cli

import (
	"context"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// seedClaim queues t1 and claims it as run r1 with the given worker token.
func seedClaim(t *testing.T, tok string) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "system", ID: "test"}}, func(tx *store.Tx) error {
		if _, err := tx.Emit("task_queued", eventlog.TaskRef{TaskID: "t1", Role: "engineer"}); err != nil {
			return err
		}
		_, err := tx.Emit("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t1", RunID: "r1"}, WorkerTokenSHA256: worker.TokenSHA(tok)})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func lastActor(t *testing.T) eventlog.Actor {
	t.Helper()
	var a eventlog.Actor
	if err := store.Open(".factory", store.Options{}).Tail(context.Background(), 0, func(e eventlog.Event) error { a = e.Actor; return nil }); err != nil {
		t.Fatal(err)
	}
	return a
}

func TestWorkerTokenIsAgentAndNeverApproves(t *testing.T) {
	t.Chdir(t.TempDir())
	withTTY(t, true) // even at a "terminal" with a quote
	Register("killswitch", Killswitch)
	Register("pending", Pending(effect.NewRegistry()))
	seedClaim(t, "tok-1")
	w := map[string]string{"EFK_WORKER_TOKEN": "tok-1"}
	if c, _, e := run(t, w, "killswitch", "on"); c != 0 {
		t.Fatal(e)
	}
	if a := lastActor(t); a.Kind != "agent" || a.ID != "r1" {
		t.Fatalf("%+v", a)
	}
	t.Setenv("EFK_WORKER_TOKEN", "")
	tok := token(t, "killswitch")
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "forged"}, "killswitch", "off", "--confirm", tok, "--quote", "yes release"); c == 0 || !strings.Contains(e, "APPROVAL_FROM_WORKER") {
		t.Fatalf("%d %s", c, e)
	}
	if a := lastActor(t); a.Kind != "agent" {
		t.Fatalf("%+v", a)
	}
	t.Setenv("EFK_WORKER_TOKEN", "")
	if c, _, e := run(t, nil, "killswitch", "off", "--confirm", tok); c != 0 {
		t.Fatalf("human tty off: %s", e)
	}
}

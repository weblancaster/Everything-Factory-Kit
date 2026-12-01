package cli

import (
	"context"
	"encoding/json"
	"flag"
	"io"
	"os"
	"path/filepath"
	"sort"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// Effects lists the registered effect kinds and their reversibility, one JSON object per line.
func Effects(reg *effect.Registry) VerbFunc {
	return func(args []string, out, _ io.Writer) error {
		if len(args) == 1 && args[0] == "--list" {
			return listEffects(out)
		}
		if len(args) > 0 {
			return efkerr.New("USAGE", "efk effects [--list]")
		}
		for _, k := range reg.Kinds() {
			b, err := json.Marshal(struct {
				Kind          string `json:"kind"`
				Pack          string `json:"pack"`
				Reversibility string `json:"reversibility"`
			}{k.Name, k.Pack, k.Reversibility.String()})
			if err != nil {
				return err
			}
			if _, err := out.Write(append(b, '\n')); err != nil {
				return err
			}
		}
		return nil
	}
}

// listEffects prints every effect on the board, with how it was approved (and the agent's
// justification for self-approvals).
func listEffects(out io.Writer) error {
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	ids := make([]string, 0, len(b.Effects))
	for id := range b.Effects {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		ef := b.Effects[id]
		if err := writeJSON(out, map[string]any{"effect": id, "kind": ef.Kind, "status": ef.Status, "needs_yes": ef.NeedsYes,
			"approved_via": ef.ApprovedVia, "approved_by": ef.ApprovedBy, "justification": ef.Justification}); err != nil {
			return err
		}
	}
	return nil
}

// actor is the caller. A caller presenting EFK_WORKER_TOKEN is an agent: its id is the run whose
// claimed event recorded that token's sha256, else "unknown-worker". EFK_RUN_ID alone also marks
// an agent. Otherwise human. See internal/approve for the honest limit of this check.
func actor(ctx context.Context, s store.Store) eventlog.Actor {
	a := baseActor(ctx, s)
	a.Model, a.Harness = identity(os.Stderr)
	return a
}

// daemonSession is "daemon:<pid>" while the daemon verb's loop runs, else "". The daemon calls
// verbs in-process as the user, so its events are human-kind; this session marker tells them
// apart from the human's own (CLI) events. Set and reset only by the Daemon verb.
var daemonSession string

// agentActor is the agent whose run claimed with the token tok (its sha256), else "unknown-worker".
func agentActor(ctx context.Context, s store.Store, tok string) eventlog.Actor {
	a := eventlog.Actor{Kind: "agent", ID: "unknown-worker"}
	if b, err := s.Board(ctx); err == nil {
		sha := worker.TokenSHA(tok)
		for _, t := range b.Tasks {
			if t.WorkerTokenSHA256 == sha && t.RunID != "" {
				a.ID = t.RunID
			}
		}
	}
	return a
}

func baseActor(ctx context.Context, s store.Store) eventlog.Actor {
	if tok := os.Getenv("EFK_WORKER_TOKEN"); tok != "" {
		return agentActor(ctx, s, tok)
	}
	if id := os.Getenv("EFK_RUN_ID"); id != "" {
		return eventlog.Actor{Kind: "agent", ID: id}
	}
	u := os.Getenv("USER")
	if u == "" {
		u = "human"
	}
	return eventlog.Actor{Kind: "human", ID: u, Session: daemonSession}
}

// killswitchUsage states plainly what the switch stops (review #295-8).
const killswitchUsage = "efk killswitch on [--reason R] | off --confirm <token> [--quote \"<human words>\" | --via app]: " +
	"on denies every irreversible and financial effect (propose and execute); reversible effects still run"

// Killswitch: `on` is allowed for any actor (stopping is always allowed); `off` goes through
// approve: the token from `efk pending` (bound to the engage event) plus a quote when not at a TTY.
func Killswitch(args []string, out, errw io.Writer) error {
	if len(args) == 0 || (args[0] != "on" && args[0] != "off") {
		return efkerr.New("USAGE", killswitchUsage)
	}
	mode := args[0]
	fs := flag.NewFlagSet("killswitch", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := fs.String("dir", ".factory", "factory state dir")
	reason := fs.String("reason", "", "why")
	confirm, quote := approvalFlags(fs)
	via := viaFlag(fs)
	if err := fs.Parse(args[1:]); err != nil {
		return efkerr.New("USAGE", err.Error())
	}
	s := store.Open(filepath.Clean(*dir), store.Options{})
	ctx := context.Background()
	defer func() { _ = s.Close(ctx) }()
	var seq uint64
	if err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		typ, data := "killswitch_engaged", eventlog.KillswitchData{Reason: *reason}
		if mode == "off" {
			if !tx.Board.Killswitch {
				return efkerr.New("KILLSWITCH_NOT_ENGAGED", "the killswitch is not engaged")
			}
			proof, err := approver.Approve(ctx, killswitchItem(tx.Board).request(), approve.Input{Confirm: *confirm, Quote: *quote, Via: *via})
			if err != nil {
				return err
			}
			typ, data.Approval = "killswitch_released", proof
		}
		e, err := tx.Emit(typ, data)
		seq = e.Seq
		return err
	}); err != nil {
		return err
	}
	b, _ := json.Marshal(struct {
		Killswitch bool   `json:"killswitch"`
		Seq        uint64 `json:"seq"`
		Scope      string `json:"scope"`
	}{mode == "on", seq, "irreversible+financial; reversible effects still run"})
	_, err := out.Write(append(b, '\n'))
	return err
}

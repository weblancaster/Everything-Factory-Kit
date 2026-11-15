package cli

import (
	"context"
	"encoding/json"
	"flag"
	"io"
	"os"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// Effects lists the registered effect kinds and their reversibility, one JSON object per line.
func Effects(reg *effect.Registry) VerbFunc {
	return func(args []string, out, _ io.Writer) error {
		if len(args) > 0 {
			return efkerr.New("USAGE", "efk effects takes no arguments")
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

// actor is the caller. A worker run (EFK_RUN_ID set by the runtime) is an agent; otherwise human.
func actor() eventlog.Actor {
	if id := os.Getenv("EFK_RUN_ID"); id != "" {
		return eventlog.Actor{Kind: "agent", ID: id}
	}
	u := os.Getenv("USER")
	if u == "" {
		u = "human"
	}
	return eventlog.Actor{Kind: "human", ID: u}
}

// killswitchUsage states plainly what the switch stops (review #295-8).
const killswitchUsage = "efk killswitch on|off [--reason R] [--yes]: on denies every irreversible and financial effect " +
	"(propose and execute); reversible effects still run"

// Killswitch: `on` is allowed for any actor (stopping is always allowed); `off` needs a human
// and explicit confirmation (--yes).
func Killswitch(args []string, out, errw io.Writer) error {
	if len(args) == 0 || (args[0] != "on" && args[0] != "off") {
		return efkerr.New("USAGE", killswitchUsage)
	}
	mode := args[0]
	fs := flag.NewFlagSet("killswitch", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := fs.String("dir", ".factory", "factory state dir")
	reason := fs.String("reason", "", "why")
	yes := fs.Bool("yes", false, "confirm releasing the killswitch (human only)")
	if err := fs.Parse(args[1:]); err != nil {
		return efkerr.New("USAGE", err.Error())
	}
	a := actor()
	typ := "killswitch_engaged"
	if mode == "off" {
		if a.Kind != "human" {
			return efkerr.New("APPROVAL_FROM_WORKER", "only a human can release the killswitch")
		}
		if !*yes {
			return efkerr.New("APPROVAL_REQUIRED", "releasing the killswitch needs confirmation: re-run with --yes")
		}
		typ = "killswitch_released"
	}
	s := store.Open(filepath.Clean(*dir), store.Options{})
	ctx := context.Background()
	defer func() { _ = s.Close(ctx) }()
	var seq uint64
	if err := s.Mutate(ctx, store.Meta{Actor: a}, func(tx *store.Tx) error {
		e, err := tx.Emit(typ, eventlog.KillswitchData{Reason: *reason})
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

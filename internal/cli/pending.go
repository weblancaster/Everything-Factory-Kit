package cli

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// pendingItem is one thing waiting for a human yes. Content is what the token binds to.
type pendingItem struct {
	ID      string `json:"id"`
	What    string `json:"what"`
	Token   string `json:"token"`
	content []byte
}

func (p pendingItem) request() approve.Request {
	return approve.Request{ID: p.ID, What: p.What, Content: p.content}
}

func killswitchItem(b board.Board) pendingItem {
	c := []byte(fmt.Sprintf("killswitch_off:%d", b.KillswitchSeq))
	return pendingItem{ID: "killswitch", What: "release the killswitch", Token: approve.Token(c), content: c}
}

func configItem(file *config.Config, n int) pendingItem {
	c := config.SafetyBlob(file)
	return pendingItem{ID: "config", What: fmt.Sprintf("apply %d safety config changes (efk config diff)", n), Token: approve.Token(c), content: c}
}

// pendingItems lists every item awaiting approval. file may be nil (no/invalid config).
func pendingItems(b board.Board, file, applied *config.Config) []pendingItem {
	var items []pendingItem
	if file != nil {
		if n := len(config.Diff(file, applied)); n > 0 {
			items = append(items, configItem(file, n))
		}
	}
	if b.Killswitch {
		items = append(items, killswitchItem(b))
	}
	var effects []pendingItem
	for id, ef := range b.Effects {
		if ef.Status == board.EffectProposed && ef.NeedsYes {
			c := []byte(id + ":" + ef.ParamsSHA256)
			effects = append(effects, pendingItem{ID: "effect:" + id, What: "execute " + ef.Kind + " " + id, Token: approve.Token(c), content: c})
		}
	}
	sort.Slice(effects, func(i, j int) bool { return effects[i].ID < effects[j].ID })
	return append(items, effects...)
}

func approvalFlags(fs *flag.FlagSet) (*string, *string) {
	return fs.String("confirm", "", "token shown by `efk pending` for this item"),
		fs.String("quote", "", "the human's exact words (required when not at a terminal)")
}

// Pending implements `efk pending`: one JSON object per item awaiting approval.
func Pending(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("pending", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk pending [--dir D] [--config F]")
		}
		ctx := context.Background()
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		b, err := s.Board(ctx)
		if err != nil {
			return err
		}
		var file, applied *config.Config
		if _, statErr := os.Stat(e.file()); statErr == nil {
			if file, applied, _, err = e.load(ctx); err != nil {
				return err
			}
		}
		for _, it := range pendingItems(b, file, applied) {
			if err := writeJSON(out, it); err != nil {
				return err
			}
		}
		return nil
	}
}

// Approve implements `efk approve effect:<id> --confirm T [--quote Q]`.
func Approve(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk approve effect:<id> --confirm <token> [--quote \"<human words>\"]  (config: efk apply; killswitch: efk killswitch off)")
	if len(args) == 0 || !strings.HasPrefix(args[0], "effect:") {
		return usage
	}
	e := &cfgEnv{}
	fs := flag.NewFlagSet("approve", flag.ContinueOnError)
	fs.SetOutput(errw)
	e.flags(fs)
	confirm, quote := approvalFlags(fs)
	if err := fs.Parse(args[1:]); err != nil {
		return efkerr.New("USAGE", err.Error())
	}
	id := strings.TrimPrefix(args[0], "effect:")
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	var seq uint64
	err := s.Mutate(ctx, store.Meta{Actor: actor()}, func(tx *store.Tx) error {
		var item *pendingItem
		for _, it := range pendingItems(tx.Board, nil, nil) {
			if it.ID == args[0] {
				item = &it
			}
		}
		if item == nil {
			return efkerr.New("EFFECT_UNKNOWN", "no effect awaiting approval: "+id)
		}
		proof, err := approver.Approve(ctx, item.request(), approve.Input{Confirm: *confirm, Quote: *quote})
		if err != nil {
			return err
		}
		ev, err := tx.Emit("effect_approved", eventlog.EffectData{EffectID: id, Approval: proof})
		seq = ev.Seq
		return err
	})
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"approved": args[0], "seq": seq})
}

// Apply implements `efk apply`: validate the file, then record its safety config as the applied
// baseline after a human approval bound to exactly that safety config.
func Apply(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("apply", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		confirm, quote := approvalFlags(fs)
		if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
			return efkerr.New("USAGE", "efk apply --confirm <token> [--quote \"<human words>\"]")
		}
		ctx := context.Background()
		file, err := config.Load(e.file(), e.opts())
		if err != nil {
			return err
		}
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		blobs := e.blobs()
		var res map[string]any
		err = s.Mutate(ctx, store.Meta{Actor: actor()}, func(tx *store.Tx) error {
			applied, err := config.AppliedAt(tx.Board.ConfigSHA256, blobs)
			if err != nil {
				return err
			}
			n := len(config.Diff(file, applied))
			if n == 0 {
				res = map[string]any{"changes": 0, "config_sha256": tx.Board.ConfigSHA256}
				return nil
			}
			item := configItem(file, n)
			proof, err := approver.Approve(ctx, item.request(), approve.Input{Confirm: *confirm, Quote: *quote})
			if err != nil {
				return err
			}
			sha, err := blobs.Put(item.content)
			if err != nil {
				return err
			}
			ev, err := tx.Emit("config_applied", eventlog.ConfigData{ConfigSHA256: sha, Changes: n, Approval: proof})
			res = map[string]any{"changes": n, "config_sha256": sha, "seq": ev.Seq}
			return err
		})
		if err != nil {
			return err
		}
		return writeJSON(out, res)
	}
}

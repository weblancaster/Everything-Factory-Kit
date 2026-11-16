package cli

import (
	"context"
	"flag"
	"io"
	"os"
	"sort"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// Kit implements `efk kit list | suggest | add <id> | remove <id> | audit-skill <dir>`.
// add/remove are human-only (refused under EFK_WORKER_TOKEN) and recorded as kit_installed /
// kit_removed; the next run wires the item's worker-side MCP server, never its kernel side.
func Kit(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk kit list | suggest | add <id> | remove <id> | audit-skill <dir>  [--dir D]")
		if len(args) == 0 {
			return usage
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("kit", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		rest := args[1:]
		var id string
		if args[0] == "add" || args[0] == "remove" || args[0] == "audit-skill" {
			if len(rest) == 0 {
				return usage
			}
			id, rest = rest[0], rest[1:]
		}
		if err := fs.Parse(rest); err != nil || fs.NArg() > 0 {
			return usage
		}
		switch args[0] {
		case "list":
			return writeJSON(out, kit.Catalog())
		case "audit-skill":
			a := kit.AuditSkill(os.DirFS(id))
			if err := writeJSON(out, a); err != nil {
				return err
			}
			if !a.Pass {
				return efkerr.New("SKILL_AUDIT_FAILED", id+" failed the skill audit; see reasons")
			}
			return nil
		case "suggest":
			return e.kitSuggest(out)
		case "add", "remove":
			return e.kitChange(args[0], id, out)
		}
		return usage
	}
}

func (e *cfgEnv) kitSuggest(out io.Writer) error {
	ctx := context.Background()
	_, applied, _, err := e.load(ctx)
	if err != nil {
		return err
	}
	if applied == nil {
		return efkerr.New("CONFIG_NOT_APPLIED", "no applied config; run `efk apply` first")
	}
	used := map[string]bool{}
	for _, r := range applied.Roles {
		if r.Stage != "" {
			used[r.Stage] = true
		}
	}
	var stages []string
	for s := range used {
		stages = append(stages, s)
	}
	sort.Strings(stages)
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	b, err := s.Board(ctx)
	if err != nil {
		return err
	}
	sug := kit.Suggest(applied.Packs, stages, installedKit(b))
	if len(sug) == 0 {
		sug = []kit.Suggestion{}
	}
	return writeJSON(out, sug)
}

func installedKit(b board.Board) []string {
	var ids []string
	for id := range b.Kit {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func (e *cfgEnv) kitChange(verb, id string, out io.Writer) error {
	if os.Getenv("EFK_WORKER_TOKEN") != "" {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot change the kit")
	}
	ent, err := kit.Find(id)
	if err != nil {
		return err
	}
	ctx := context.Background()
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	stage := ""
	if len(ent.Stages) > 0 {
		stage = ent.Stages[0]
	}
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		_, in := tx.Board.Kit[id]
		if verb == "add" && in || verb == "remove" && !in {
			return nil // idempotent
		}
		typ := map[string]string{"add": "kit_installed", "remove": "kit_removed"}[verb]
		_, err := tx.Emit(typ, eventlog.KitData{ItemID: id, Type: ent.Type, Stage: stage, Trust: ent.Trust, Source: ent.Source})
		return err
	})
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"id": id, verb + "ed": true, "worker_tools": ent.WorkerTools(), "effect_gate": ent.EffectGate})
}

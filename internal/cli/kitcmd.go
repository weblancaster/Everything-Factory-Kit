package cli

import (
	"context"
	"flag"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// Kit implements `efk kit list | suggest | add <id> | remove <id> | decline <id> | audit-skill <dir>`.
// add/remove/decline are human-only (refused under EFK_WORKER_TOKEN) and recorded as kit_installed /
// kit_removed / kit_declined; the next run wires the item's worker-side MCP server, never its kernel side.
// add and decline are the human's answers to an `efk discover` recommendation.
func Kit(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk kit list | suggest | add <id> | remove <id> | decline <id> | audit-skill <dir>  [--dir D]  (add mcp:<slug> --command <bin> [--arg a]...; add skill:<id> --accept-warnings)")
		if len(args) == 0 {
			return usage
		}
		e := &cfgEnv{reg: reg}
		fs := flag.NewFlagSet("kit", flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		var mcpArgs multi
		command := fs.String("command", "", "MCP server command (add mcp:<slug> only)")
		acceptWarnings := fs.Bool("accept-warnings", false, "accept skill audit warnings (add skill:<id> only)")
		fs.Var(&mcpArgs, "arg", "MCP server argument (repeatable; add mcp:<slug> only)")
		rest := args[1:]
		var id string
		if args[0] == "add" || args[0] == "remove" || args[0] == "decline" || args[0] == "audit-skill" {
			if len(rest) == 0 {
				return usage
			}
			id, rest = rest[0], rest[1:]
		}
		if err := fs.Parse(rest); err != nil || fs.NArg() > 0 {
			return usage
		}
		given := false
		fs.Visit(func(f *flag.Flag) { given = given || f.Name == "command" || f.Name == "arg" })
		if given && !(args[0] == "add" && strings.HasPrefix(id, "mcp:")) {
			return usage
		}
		if *acceptWarnings && !(args[0] == "add" && strings.HasPrefix(id, "skill:")) {
			return usage
		}
		switch args[0] {
		case "list":
			return e.kitList(out)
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
			return e.kitChange(args[0], id, *command, given, mcpArgs, *acceptWarnings, out)
		case "decline":
			return e.kitDecline(id, out)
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

func (e *cfgEnv) kitChange(verb, id, command string, commandGiven bool, mcpArgs []string, acceptWarnings bool, out io.Writer) error {
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot change the kit")
	}
	switch {
	case strings.HasPrefix(id, "skill:"):
		if verb == "remove" {
			return e.kitRemoveDiscovered(id, out)
		}
		return e.kitAddSkill(id, acceptWarnings, out)
	case strings.HasPrefix(id, "mcp:"):
		if verb == "remove" {
			return e.kitRemoveDiscovered(id, out)
		}
		return e.kitAddMCP(id, command, commandGiven, mcpArgs, out)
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

type kitListItem struct {
	kit.Entry
	Wired bool `json:"wired"`
}

type kitListInstalled struct {
	ID     string `json:"id"`
	Type   string `json:"type"`
	Trust  string `json:"trust"`
	Source string `json:"source"`
	Wired  bool   `json:"wired"`
	Note   string `json:"note,omitempty"`
	// Warnings are the audit warnings accepted at install; Digest pins the vendored files.
	Warnings []string `json:"warnings,omitempty"`
	Digest   string   `json:"digest,omitempty"`
}

const mcpNote = "recorded only; not passed to workers (no tool allowlist yet)"

// kitList prints the catalogue plus the installed skill:/mcp: items of this factory.
func (e *cfgEnv) kitList(out io.Writer) error {
	res := []any{}
	for _, c := range kit.Catalog() {
		res = append(res, kitListItem{Entry: c, Wired: true})
	}
	if _, err := os.Stat(filepath.Join(e.dir, "events.jsonl")); err == nil {
		ctx := context.Background()
		s := e.store()
		defer func() { _ = s.Close(ctx) }()
		b, err := s.Board(ctx)
		if err != nil {
			return err
		}
		for _, id := range installedKit(b) {
			it := b.Kit[id]
			switch {
			case strings.HasPrefix(id, "skill:"):
				res = append(res, kitListInstalled{ID: id, Type: it.Type, Trust: it.Trust, Source: it.Source, Wired: true, Warnings: it.Warnings, Digest: it.Digest})
			case strings.HasPrefix(id, "mcp:"):
				res = append(res, kitListInstalled{ID: id, Type: it.Type, Trust: it.Trust, Source: it.Source, Wired: false, Note: mcpNote})
			}
		}
	}
	return writeJSON(out, res)
}

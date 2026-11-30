package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/discover"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/market"
)

const packUsage = "efk pack list | show <id> | install <id> | export [--id ID] [--name N] [--summary S] | validate (<file> | --stdin) | publish (<file> | --stdin) [--contact KIND:VALUE]  [--dir D]"

// packSrc reads the public registry; tests swap it.
var packSrc discover.Source = discover.HTTPSource{}

// Pack implements `efk pack …`: browse the shared-pack registry, start a new interview from a
// pack, and export, validate or publish this factory's pipeline as a pack.
func Pack(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", packUsage)
	if len(args) == 0 {
		return usage
	}
	sub, rest := args[0], args[1:]
	var pos []string
	for len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		pos, rest = append(pos, rest[0]), rest[1:]
	}
	fs := flag.NewFlagSet("pack", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	_ = fs.Bool("json", true, "JSON output (always on)")
	id := fs.String("id", "", "export: pack id (default: the folder name)")
	name := fs.String("name", "", "export: pack name")
	summary := fs.String("summary", "", "export: one-line summary")
	fromStdin := fs.Bool("stdin", false, "validate, publish: read the pack from stdin")
	contact := fs.String("contact", "", "publish: how people reach you, public: github:<login> | x:<handle> | website:<https://address> | email:<address>")
	if err := fs.Parse(rest); err != nil || fs.NArg() > 0 {
		return usage
	}
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot use the pack marketplace")
	}
	ctx := context.Background()
	switch {
	case sub == "list" && len(pos) == 0:
		ix, err := market.List(ctx, packSrc)
		if err != nil {
			return err
		}
		return writeJSON(out, map[string]any{"registry": market.RegistryRepo, "packs": ix.Packs})
	case sub == "show" && len(pos) == 1:
		e, p, err := market.Get(ctx, packSrc, pos[0])
		if err != nil {
			return err
		}
		return writeJSON(out, map[string]any{"entry": e, "pack": p})
	case sub == "install" && len(pos) == 1:
		return packInstall(ctx, filepath.Clean(*dir), pos[0], out)
	case sub == "export" && len(pos) == 0:
		return packExport(filepath.Clean(*dir), *id, *name, *summary, out)
	case (sub == "validate" || sub == "publish") && ((len(pos) == 1 && !*fromStdin) || (len(pos) == 0 && *fromStdin)):
		b, err := readPack(pos, *fromStdin)
		if err != nil {
			return err
		}
		p, err := market.Parse(b)
		if err != nil {
			return err
		}
		if sub == "validate" {
			return writeJSON(out, map[string]any{"valid": true, "id": p.ID, "workflows": len(p.Workflows)})
		}
		return packPublish(ctx, p, *contact, out)
	}
	return usage
}

func readPack(pos []string, fromStdin bool) ([]byte, error) {
	var r io.Reader = os.Stdin
	if !fromStdin {
		f, err := os.Open(pos[0])
		if err != nil {
			return nil, efkerr.New("MARKET_PACK_INVALID", err.Error())
		}
		defer f.Close()
		r = f
	}
	b, err := io.ReadAll(io.LimitReader(r, market.MaxPackBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > market.MaxPackBytes {
		return nil, efkerr.New("MARKET_PACK_INVALID", "pack is over 64 KB")
	}
	return b, nil
}

// packInstall seeds a new interview in dir (the factory state dir) from a registry pack.
func packInstall(ctx context.Context, dir, id string, out io.Writer) error {
	iv := ivFiles{dir: dir}
	for _, f := range []string{iv.state(), iv.intent(), filepath.Join(dir, "efk.yaml")} {
		if _, err := os.Stat(f); err == nil {
			return efkerr.New("MARKET_FOLDER_IN_USE", f+" exists")
		}
	}
	e, p, err := market.Get(ctx, packSrc, id)
	if err != nil {
		return err
	}
	s, err := market.Seed(p)
	if err != nil {
		return err
	}
	if err := iv.save(s); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"installed": e.ID, "name": p.Name, "author": e.Author,
		"workflows": len(p.Workflows), "next": "efk interview next"})
}

var slugBad = regexp.MustCompile(`[^a-z0-9]+`)

// packExport prints a pack drafted from <dir>/intent.yaml. Everything but an empty name or
// summary (the human writes those before publish) must already validate: a goal or step that
// fails is refused here, naming intent.yaml, where the human can fix it.
func packExport(dir, id, name, summary string, out io.Writer) error {
	b, err := os.ReadFile(ivFiles{dir: dir}.intent())
	if errors.Is(err, os.ErrNotExist) {
		return efkerr.New("MARKET_NO_INTENT", "no "+ivFiles{dir: dir}.intent())
	} else if err != nil {
		return err
	}
	in, err := interview.ParseIntent(b)
	if err != nil {
		return err
	}
	if id == "" {
		abs, _ := filepath.Abs(dir)
		id = strings.Trim(slugBad.ReplaceAllString(strings.ToLower(filepath.Base(filepath.Dir(abs))), "-"), "-")
		if len(id) > 48 {
			id = strings.TrimRight(id[:48], "-")
		}
		if len(id) < 2 {
			id = "my-pipeline"
		}
	}
	p := market.FromIntent(in, id, name, summary)
	check := p
	if strings.TrimSpace(check.Name) == "" {
		check.Name = "draft"
	}
	if strings.TrimSpace(check.Summary) == "" {
		check.Summary = "draft"
	}
	if err := market.Validate(check); err != nil {
		var e *efkerr.Error
		if errors.As(err, &e) {
			return efkerr.New(e.Code, ivFiles{dir: dir}.intent()+": "+e.Message)
		}
		return err
	}
	enc := json.NewEncoder(out)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	return enc.Encode(p)
}

package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// approver decides human approvals for every approving verb. Tests swap it.
var approver approve.Approver = approve.Local{}

type multi []string

func (m *multi) String() string     { return strings.Join(*m, ",") }
func (m *multi) Set(v string) error { *m = append(*m, v); return nil }

// cfgEnv is the shared state of config-reading verbs.
type cfgEnv struct {
	dir, path string
	sets      multi
	reg       *effect.Registry
	// strict refuses reserved env_allow names (ENV_ALLOW_RESERVED). Only apply, config check,
	// config set and config schema set it; every other verb loads an applied factory tolerantly.
	strict bool
}

func (e *cfgEnv) flags(fs *flag.FlagSet) {
	d := ".factory"
	if v := os.Getenv("EFK_DIR"); v != "" { // set for workers, whose cwd is their workspace
		d = v
	}
	fs.StringVar(&e.dir, "dir", d, "factory state dir")
	fs.StringVar(&e.path, "config", "", "config file (default <dir>/efk.yaml)")
	fs.Var(&e.sets, "set", "operational override key=value (repeatable)")
}

func (e *cfgEnv) absDir() string {
	d, _ := filepath.Abs(filepath.Clean(e.dir))
	return d
}

func (e *cfgEnv) file() string {
	if e.path != "" {
		return e.path
	}
	return filepath.Join(e.dir, "efk.yaml")
}

func (e *cfgEnv) blobs() eventlog.Blobs {
	return eventlog.Blobs{Dir: filepath.Join(filepath.Clean(e.dir), "blobs", "sha256")}
}

func (e *cfgEnv) opts() config.Options {
	kinds := map[string][]string{}
	if e.reg != nil {
		for _, k := range e.reg.Kinds() {
			kinds[k.Name] = k.Secrets
		}
	}
	return config.Options{Kinds: kinds, RefuseReservedEnv: e.strict}
}

func (e *cfgEnv) store() *store.FSStore { return store.Open(filepath.Clean(e.dir), store.Options{}) }

// load returns the file config, the applied baseline (nil if never applied) and its sha.
func (e *cfgEnv) load(ctx context.Context) (*config.Config, *config.Config, string, error) {
	file, err := config.Load(e.file(), e.opts())
	if err != nil {
		return nil, nil, "", err
	}
	s := e.store()
	defer func() { _ = s.Close(ctx) }()
	applied, sha, err := config.Applied(ctx, s, e.blobs())
	return file, applied, sha, err
}

// warnPending prints the CONFIG_PENDING line when the file has safety changes not yet applied.
func warnPending(errw io.Writer, file, applied *config.Config) {
	if n := len(config.Diff(file, applied)); n > 0 {
		_, _ = fmt.Fprintf(errw, "CONFIG_PENDING: %d safety changes not applied (efk config diff)\n", n)
	}
}

func printOverrides(errw io.Writer, ov []config.Override) {
	for _, o := range ov {
		_, _ = fmt.Fprintln(errw, "override "+o.String())
	}
}

func writeJSON(out io.Writer, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = out.Write(append(b, '\n'))
	return err
}

// Config implements `efk config check|show|diff|docs|at`.
func Config(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error {
		usage := efkerr.New("USAGE", "efk config check | show [--effective] [--sources] | diff | docs | at <run_id> | schema --json | set [--expect-sha S] [--dry-run] (<key> <value>... | --yaml -)")
		if len(args) == 0 {
			return usage
		}
		sub := args[0]
		e := &cfgEnv{reg: reg, strict: sub == "check" || isSetOrSchema(sub)}
		if isSetOrSchema(sub) {
			e.dir = ".factory"
			if v := os.Getenv("EFK_DIR"); v != "" {
				e.dir = v
			}
			if sub == "set" {
				return configSet(e, args[1:], out, errw)
			}
			return configSchema(e, args[1:], out, errw)
		}
		fs := flag.NewFlagSet("config "+sub, flag.ContinueOnError)
		fs.SetOutput(errw)
		e.flags(fs)
		effective := fs.Bool("effective", false, "show the effective config (defaults ← file operational ← applied safety ← overrides)")
		sources := fs.Bool("sources", false, "show where each effective value came from")
		if err := fs.Parse(args[1:]); err != nil {
			return efkerr.New("USAGE", err.Error())
		}
		ctx := context.Background()
		switch sub {
		case "docs":
			_, err := io.WriteString(out, config.Docs())
			return err
		case "at":
			if fs.NArg() != 1 {
				return usage
			}
			return configAt(ctx, e, fs.Arg(0), out)
		case "check", "show", "diff":
		default:
			return usage
		}
		file, applied, appliedSHA, err := e.load(ctx)
		if err != nil {
			return err
		}
		ov, err := config.ParseOverrides(e.sets, os.Environ(), file)
		if err != nil {
			return err
		}
		printOverrides(errw, ov)
		warnPending(errw, file, applied)
		switch sub {
		case "check":
			if _, _, err := config.Effective(file, applied, ov); err != nil {
				return err
			}
			return writeJSON(out, map[string]any{"ok": true, "applied_sha256": appliedSHA, "pending": len(config.Diff(file, applied))})
		case "diff":
			for _, c := range config.Diff(file, applied) {
				if err := writeJSON(out, c); err != nil {
					return err
				}
			}
			return nil
		}
		show := file
		var src config.Sources
		if *effective || *sources {
			if show, src, err = config.Effective(file, applied, ov); err != nil {
				return err
			}
		}
		if *sources {
			flat := config.Flatten(show)
			keys := make([]string, 0, len(flat))
			for k := range flat {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				s := src[k]
				if s == "" { // a leaf below an annotated map (e.g. gates.commands.test)
					for p := k; s == "" && strings.Contains(p, "."); {
						p = p[:strings.LastIndex(p, ".")]
						s = src[p]
					}
				}
				if _, err := fmt.Fprintf(out, "%s\t%v\t%s\n", k, flat[k], s); err != nil {
					return err
				}
			}
			return nil
		}
		b, err := yaml.Marshal(show)
		if err != nil {
			return err
		}
		_, err = out.Write(b)
		return err
	}
}

// configAt prints the effective config recorded by the `claimed` event of run id.
func configAt(ctx context.Context, e *cfgEnv, runID string, out io.Writer) error {
	var sha string
	err := eventlog.ReadFrom(ctx, filepath.Join(filepath.Clean(e.dir), "events.jsonl"), 0, "", 0, func(ev eventlog.Event, _ int64) error {
		if ev.Type != "claimed" {
			return nil
		}
		var d eventlog.RunData
		if json.Unmarshal(ev.Data, &d) == nil && d.RunID == runID && d.ConfigSHA256 != "" {
			sha = d.ConfigSHA256
		}
		return nil
	})
	if err != nil {
		return err
	}
	if sha == "" {
		return efkerr.New("RUN_NOT_FOUND", "no claimed event with a config record for run "+runID)
	}
	body, err := e.blobs().Get(sha)
	if err != nil {
		return efkerr.New("CONFIG_BASELINE_TAMPERED", err.Error())
	}
	var c config.Config
	if err := json.Unmarshal(body, &c); err != nil {
		return err
	}
	b, err := yaml.Marshal(&c)
	if err != nil {
		return err
	}
	_, err = out.Write(b)
	return err
}

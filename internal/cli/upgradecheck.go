package cli

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

// exitStatus is returned by a verb that already printed its output and only needs a process
// exit code; Run returns the code without writing an error object.
type exitStatus int

func (e exitStatus) Error() string { return fmt.Sprintf("exit %d", int(e)) }

type upgradeFactory struct {
	ID      string `json:"id"`
	Path    string `json:"path"`
	Verdict string `json:"verdict"` // ok | refuse | missing | error
	Detail  string `json:"detail"`
}

type upgradeRegistryErr struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type upgradeReport struct {
	Status        string              `json:"status"` // ok | warn | fail
	RegistryError *upgradeRegistryErr `json:"registry_error"`
	Factories     []upgradeFactory    `json:"factories"`
}

// checkFactory judges one registered factory against this binary. Only the event log is
// versioned; efk.yaml uses its own schema version and snapshot.json is a rebuilt cache.
func checkFactory(e registry.Entry) upgradeFactory {
	f := upgradeFactory{ID: e.ID, Path: e.Root, Verdict: "ok"}
	if _, err := os.Stat(e.Root); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			f.Verdict, f.Detail = "missing", "path no longer exists"
		} else {
			f.Verdict, f.Detail = "error", err.Error()
		}
		return f
	}
	dir := filepath.Join(e.Root, ".factory")
	if _, err := config.Load(filepath.Join(dir, "efk.yaml"), config.Options{}); err != nil {
		f.Verdict, f.Detail = "error", "config unreadable: "+err.Error()
		return f
	}
	v, err := eventlog.Format(filepath.Join(dir, "events.jsonl"))
	switch {
	case err != nil:
		f.Verdict, f.Detail = "error", "event log unreadable: "+err.Error()
	case v > eventlog.FormatVersion:
		f.Verdict, f.Detail = "refuse", fmt.Sprintf("FORMAT_NEWER: log format v%d, this efk understands up to v%d", v, eventlog.FormatVersion)
	case v != 0 && v < eventlog.FormatVersion:
		f.Verdict, f.Detail = "refuse", fmt.Sprintf("FORMAT_OLDER_UNSUPPORTED: log format v%d has no migration to v%d", v, eventlog.FormatVersion)
	}
	return f
}

// upgradeCheck builds the report for every registered factory. Read-only.
func upgradeCheck() upgradeReport {
	r := upgradeReport{Status: "ok", Factories: []upgradeFactory{}}
	reg, err := registry.Read()
	if err != nil {
		code, msg := "INTERNAL", err.Error()
		var ee *efkerr.Error
		if errors.As(err, &ee) {
			code, msg = ee.Code, ee.Message
		}
		r.Status, r.RegistryError = "fail", &upgradeRegistryErr{Code: code, Message: msg}
		return r
	}
	for _, e := range reg.Factories {
		f := checkFactory(e)
		r.Factories = append(r.Factories, f)
		switch f.Verdict {
		case "refuse", "error":
			r.Status = "fail"
		case "missing":
			if r.Status == "ok" {
				r.Status = "warn"
			}
		}
	}
	return r
}

// blocking returns the factories that stop a binary takeover (refuse or error).
func (r upgradeReport) blocking() []upgradeFactory {
	var out []upgradeFactory
	for _, f := range r.Factories {
		if f.Verdict == "refuse" || f.Verdict == "error" {
			out = append(out, f)
		}
	}
	return out
}

// Upgrade implements `efk upgrade check [--json]`: tell whether this binary can take over every
// registered factory. Exit 0 for ok/warn, 1 for fail.
func Upgrade(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk upgrade check [--json]")
	if len(args) == 0 || args[0] != "check" {
		return usage
	}
	fs := flag.NewFlagSet("upgrade check", flag.ContinueOnError)
	fs.SetOutput(errw)
	asJSON := fs.Bool("json", false, "print JSON")
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	r := upgradeCheck()
	if *asJSON {
		if err := writeJSON(out, r); err != nil {
			return err
		}
	} else {
		if r.RegistryError != nil {
			fmt.Fprintf(out, "registry: %s: %s\n", r.RegistryError.Code, r.RegistryError.Message)
		}
		for _, f := range r.Factories {
			fmt.Fprintf(out, "%s  %s  %s  %s\n", f.ID, f.Verdict, f.Path, f.Detail)
		}
		fmt.Fprintf(out, "status: %s\n", r.Status)
	}
	if r.Status == "fail" {
		return exitStatus(1)
	}
	return nil
}

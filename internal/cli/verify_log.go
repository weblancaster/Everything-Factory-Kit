package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// VerifyLog streams the event log from offset 0 and verifies the hash chain.
func VerifyLog(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("verify-log", flag.ContinueOnError)
	fs.SetOutput(errw)
	path := fs.String("log", filepath.Join(".factory", "events.jsonl"), "event log path")
	if err := fs.Parse(args); err != nil {
		return efkerr.New("USAGE", err.Error())
	}
	n, head := 0, ""
	err := eventlog.ReadFrom(context.Background(), *path, 0, "", 0, func(e eventlog.Event, _ int64) error {
		n++
		head = e.Hash
		return nil
	})
	switch {
	case errors.Is(err, eventlog.ErrChain):
		return efkerr.New("EVENT_LOG_TAMPERED", err.Error())
	case errors.Is(err, eventlog.ErrCorrupt):
		return efkerr.New("EVENT_LOG_CORRUPT", err.Error())
	case err != nil:
		return err
	}
	b, err := json.Marshal(struct {
		OK     bool   `json:"ok"`
		Events int    `json:"events"`
		Head   string `json:"head"`
	}{true, n, head})
	if err != nil {
		return err
	}
	_, err = out.Write(append(b, '\n'))
	return err
}

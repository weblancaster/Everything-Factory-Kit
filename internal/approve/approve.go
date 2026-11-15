// Package approve turns a human's yes into a recorded proof. Kernel package: no runtime imports.
//
// A human approves an item by echoing the token `efk pending` showed for it (`--confirm <token>`),
// binding the yes to the exact content they saw, plus `--quote "<their words>"` when the yes came
// through a chat or non-terminal channel. Port of src/challenge.ts (confirmToken/assertConfirm/
// humanApprovalProof).
//
// Worker detection is a stopgap until M4b: refuse when EFK_RUN_ID is set, and refuse a non-TTY
// caller that gives no quote. M4b gives workers a separate, non-approving credential and approvals
// then require the human credential, not just the absence of an env var.
package approve

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

// Request is what the human is asked to approve. Content is the exact bytes they were shown.
type Request struct {
	ID      string
	What    string
	Content []byte
}

// Token is the short fingerprint of content: first 8 hex of sha256.
func Token(content []byte) string {
	s := sha256.Sum256(content)
	return hex.EncodeToString(s[:])[:8]
}

// Input is what the approving command was given.
type Input struct {
	Confirm string
	Quote   string
}

// Approver decides whether in is a valid human yes for r.
type Approver interface {
	Approve(ctx context.Context, r Request, in Input) (eventlog.Approval, error)
}

// Local approves from this process: a human terminal, or a chat front-end relaying a quote.
type Local struct {
	Getenv   func(string) string // default os.Getenv
	StdinTTY func() bool         // default: stdin is a character device
}

func stdinTTY() bool {
	st, err := os.Stdin.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

func (l Local) Approve(_ context.Context, r Request, in Input) (eventlog.Approval, error) {
	getenv, tty := l.Getenv, l.StdinTTY
	if getenv == nil {
		getenv = os.Getenv
	}
	if tty == nil {
		tty = stdinTTY
	}
	if getenv("EFK_RUN_ID") != "" {
		return eventlog.Approval{}, efkerr.New("APPROVAL_FROM_WORKER", fmt.Sprintf("%s: approval is refused from a worker run", r.What))
	}
	quote := strings.TrimSpace(in.Quote)
	if quote == "" && !tty() {
		return eventlog.Approval{}, efkerr.New("APPROVAL_QUOTE_REQUIRED", fmt.Sprintf("%s: stdin is not a terminal; pass --quote with the human's exact words", r.What))
	}
	want, given := Token(r.Content), strings.ToLower(strings.TrimSpace(in.Confirm))
	if given == "" {
		return eventlog.Approval{}, efkerr.New("APPROVAL_CONFIRM_REQUIRED", fmt.Sprintf("%s needs --confirm %s (shown by `efk pending`)", r.What, "<token>"))
	}
	if given != want {
		return eventlog.Approval{}, efkerr.New("APPROVAL_STALE", fmt.Sprintf("%s changed since it was shown (confirm %s != current %s)", r.What, given, want))
	}
	if quote == "" {
		return eventlog.Approval{ApprovedVia: "tty", Confirm: want}, nil
	}
	s := sha256.Sum256([]byte(quote))
	return eventlog.Approval{ApprovedVia: "chat", Quote: quote, QuoteSHA256: hex.EncodeToString(s[:]), Confirm: want}, nil
}

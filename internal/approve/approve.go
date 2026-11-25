// Package approve turns a human's yes into a recorded proof. Kernel package: no runtime imports.
//
// A human approves an item by echoing the token `efk pending` showed for it (`--confirm <token>`),
// binding the yes to the exact content they saw, plus `--quote "<their words>"` when the yes came
// through a chat or non-terminal channel. Port of src/challenge.ts (confirmToken/assertConfirm/
// humanApprovalProof).
//
// Human approval is NOT cryptographically bound to a human: a process that can run efk can
// produce the inputs. Agents may approve their own effects openly (Self, ApprovedVia "self") where
// the applied config allows it, so the control that matters is that `efk apply` (which can turn
// self-approval on) is a human act. Caller audit (ppid, parent name, tty path) makes a forged
// human yes visible after the fact. A Touch ID / OS-auth gate for apply and killswitch off is a
// planned future item.
//
// Worker credential (M4b): every worker is spawned with EFK_WORKER_TOKEN, a per-run random token
// whose sha256 is recorded on its `claimed` event. Any caller presenting a worker token is an
// agent and is refused (APPROVAL_FROM_WORKER) regardless of TTY or quote; EFK_RUN_ID is refused
// too. A human yes = no worker token AND (a real terminal OR --quote OR --via app).
//
// Honest limit: a worker runs as the same OS user. One that unsets its own EFK_WORKER_TOKEN and
// EFK_RUN_ID and invents a --quote is not stopped by this process. The real fix is OS-level
// separation (workers as a different user or in a sandbox that can't reach approvals) — a future
// item, not built.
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

// ViaApp is the approval channel of the desktop app (`--via app`).
const ViaApp = "app"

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
	// Via names a non-terminal approval channel. Only "app" (the desktop app, after its modal
	// showed the human the item) is accepted; it carries no quote.
	Via string
}

// Approver decides whether in is a valid human yes for r.
type Approver interface {
	Approve(ctx context.Context, r Request, in Input) (eventlog.Approval, error)
}

// Local approves from this process: a human terminal, or a chat front-end relaying a quote.
type Local struct {
	Getenv   func(string) string // default os.Getenv
	StdinTTY func() bool         // default: stdin is a real terminal (termios / console mode)
	Caller   func() Caller       // default currentCaller
}

// Caller is who invoked the approving command, recorded for audit.
type Caller struct {
	PPID   int
	Parent string
	TTY    string
}

// StdinTTY reports whether this process's stdin is a real terminal: the check Local makes when
// its StdinTTY is nil. /dev/null and pipes are not.
func StdinTTY() bool { return stdinTTY() }

func (l Local) Approve(_ context.Context, r Request, in Input) (eventlog.Approval, error) {
	getenv, tty := l.Getenv, l.StdinTTY
	if getenv == nil {
		getenv = os.Getenv
	}
	if tty == nil {
		tty = stdinTTY
	}
	if getenv("EFK_WORKER_TOKEN") != "" || getenv("EFK_RUN_ID") != "" {
		return eventlog.Approval{}, efkerr.New("APPROVAL_FROM_WORKER", fmt.Sprintf("%s: approval is refused from a worker run", r.What))
	}
	quote := strings.TrimSpace(in.Quote)
	app := false
	switch in.Via {
	case "":
	case ViaApp:
		if quote != "" {
			return eventlog.Approval{}, efkerr.New("USAGE", "--via app does not take --quote; the app's Approve button is the human's yes")
		}
		app = true
	default:
		return eventlog.Approval{}, efkerr.New("USAGE", "--via must be \"app\" when given")
	}
	if !app && quote == "" && !tty() {
		return eventlog.Approval{}, efkerr.New("APPROVAL_QUOTE_REQUIRED", fmt.Sprintf("%s: stdin is not a terminal; pass --quote with the human's exact words", r.What))
	}
	want, given := Token(r.Content), strings.ToLower(strings.TrimSpace(in.Confirm))
	if given == "" {
		return eventlog.Approval{}, efkerr.New("APPROVAL_CONFIRM_REQUIRED", fmt.Sprintf("%s needs --confirm %s (shown by `efk pending`)", r.What, "<token>"))
	}
	if given != want {
		// Never print the current token: that would hand it to whoever guessed wrong.
		return eventlog.Approval{}, efkerr.New("APPROVAL_STALE", fmt.Sprintf("%s changed since it was shown (or the token is wrong); run `efk pending` again", r.What))
	}
	who := l.Caller
	if who == nil {
		who = currentCaller
	}
	c := who()
	a := eventlog.Approval{ApprovedVia: "tty", Confirm: want, PPID: c.PPID, ParentName: c.Parent, TTYPath: c.TTY}
	if app {
		a.ApprovedVia = ViaApp
	}
	if quote != "" {
		s := sha256.Sum256([]byte(quote))
		a.ApprovedVia, a.Quote, a.QuoteSHA256 = "chat", quote, hex.EncodeToString(s[:])
	}
	return a, nil
}

// SelfInput is an agent's request to approve its own effect.
type SelfInput struct {
	Allowed       bool   // from the APPLIED config for this kind (config.SelfApproveDecision)
	Reason        string // why it is allowed (config.SelfApproveReason*); recorded on the proof
	MinChars      int
	Justification string
	RunID, Model  string
	Used          map[string]bool // justification sha256s already used for other effects in this run
}

// Self turns an agent's justification into a self-approval proof. It never bypasses policy:
// the effect pipeline still evaluates killswitch, limits and checks at execute.
func Self(in SelfInput) (eventlog.Approval, error) {
	if !in.Allowed {
		return eventlog.Approval{}, efkerr.New("SELF_APPROVE_DISABLED", "agents may not approve this effect kind; a human must (efk pending)")
	}
	j := strings.TrimSpace(in.Justification)
	if len([]rune(j)) < in.MinChars {
		return eventlog.Approval{}, efkerr.New("JUSTIFICATION_TOO_SHORT", fmt.Sprintf("--justify needs at least %d characters explaining why this effect is safe and needed", in.MinChars))
	}
	h := sha(j)
	if in.Used[h] {
		return eventlog.Approval{}, efkerr.New("JUSTIFICATION_REUSED", "this justification was already used for another effect in this run; write one specific to this effect")
	}
	return eventlog.Approval{ApprovedVia: "self", Actor: "agent:" + in.RunID + ":" + in.Model,
		Justification: j, JustificationSHA256: h, SelfApproveReason: in.Reason}, nil
}

func sha(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

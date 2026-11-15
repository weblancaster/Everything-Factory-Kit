package approve

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// Review #297-8: a human approval records who called (ppid, parent name, tty path).
func TestApprovalRecordsCaller(t *testing.T) {
	req := Request{ID: "x", What: "x", Content: []byte("v1")}
	l := Local{Getenv: func(string) string { return "" }, StdinTTY: func() bool { return true },
		Caller: func() Caller { return Caller{PPID: 42, Parent: "zsh", TTY: "/dev/ttys003"} }}
	p, err := l.Approve(context.Background(), req, Input{Confirm: Token(req.Content)})
	if err != nil || p.PPID != 42 || p.ParentName != "zsh" || p.TTYPath != "/dev/ttys003" {
		t.Fatalf("%v %+v", err, p)
	}
	if c := currentCaller(); c.PPID != os.Getppid() || c.Parent == "" {
		t.Fatalf("real caller: %+v", c)
	}
}

// User decision 2026-11-15: self-approval needs a long-enough, non-repeated justification.
func TestSelf(t *testing.T) {
	ok := "the PR is green, reviewed by the checker and only touches docs"
	cases := []struct {
		in   SelfInput
		code string
	}{
		{SelfInput{Allowed: false, Justification: ok, MinChars: 40}, "SELF_APPROVE_DISABLED"},
		{SelfInput{Allowed: true, Justification: "  lgtm  ", MinChars: 40}, "JUSTIFICATION_TOO_SHORT"},
		{SelfInput{Allowed: true, Justification: ok, MinChars: 40, Used: map[string]bool{sha(ok): true}}, "JUSTIFICATION_REUSED"},
		{SelfInput{Allowed: true, Justification: ok, MinChars: 40, RunID: "r1", Model: "m"}, ""},
	}
	for i, c := range cases {
		p, err := Self(c.in)
		if c.code != "" {
			var e *efkerr.Error
			if !errors.As(err, &e) || e.Code != c.code {
				t.Errorf("%d: %v", i, err)
			}
			continue
		}
		if err != nil || p.ApprovedVia != "self" || p.Actor != "agent:r1:m" || p.Justification != ok || p.JustificationSHA256 != sha(ok) {
			t.Errorf("%d: %v %+v", i, err, p)
		}
	}
}

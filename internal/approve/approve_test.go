package approve

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func TestToken(t *testing.T) {
	if Token([]byte("abc")) != "ba7816bf" {
		t.Fatal(Token([]byte("abc")))
	}
}

func TestLocal(t *testing.T) {
	req := Request{ID: "config", What: "config change", Content: []byte("v1")}
	tok := Token(req.Content)
	env := func(run string) func(string) string {
		return func(k string) string {
			if k == "EFK_RUN_ID" {
				return run
			}
			return ""
		}
	}
	yes, no := func() bool { return true }, func() bool { return false }
	cases := []struct {
		name string
		l    Local
		in   Input
		code string
		via  string
	}{
		{"worker", Local{env("r1"), yes, nil}, Input{Confirm: tok, Quote: "ship it"}, "APPROVAL_FROM_WORKER", ""},
		{"no tty no quote", Local{env(""), no, nil}, Input{Confirm: tok, Quote: ""}, "APPROVAL_QUOTE_REQUIRED", ""},
		{"no tty blank quote", Local{env(""), no, nil}, Input{Confirm: tok, Quote: "   "}, "APPROVAL_QUOTE_REQUIRED", ""},
		{"no confirm", Local{env(""), yes, nil}, Input{Confirm: "", Quote: ""}, "APPROVAL_CONFIRM_REQUIRED", ""},
		{"stale", Local{env(""), yes, nil}, Input{Confirm: "deadbeef", Quote: ""}, "APPROVAL_STALE", ""},
		{"tty", Local{env(""), yes, nil}, Input{Confirm: tok, Quote: ""}, "", "tty"},
		{"chat", Local{env(""), no, nil}, Input{Confirm: " " + tok + " ", Quote: "yes, apply it"}, "", "chat"},
	}
	for _, c := range cases {
		p, err := c.l.Approve(context.Background(), req, c.in)
		var e *efkerr.Error
		if c.code != "" {
			if !errors.As(err, &e) || e.Code != c.code {
				t.Errorf("%s: want %s got %v", c.name, c.code, err)
			}
			continue
		}
		if err != nil || p.ApprovedVia != c.via || p.Confirm != tok {
			t.Errorf("%s: %v %+v", c.name, err, p)
		}
		if c.via == "chat" && (p.Quote != "yes, apply it" || len(p.QuoteSHA256) != 64) {
			t.Errorf("chat proof: %+v", p)
		}
	}
}

func TestWorkerTokenRefusedRegardless(t *testing.T) {
	req := Request{ID: "config", What: "config change", Content: []byte("v1")}
	tok := Token(req.Content)
	worker := func(k string) string {
		if k == "EFK_WORKER_TOKEN" {
			return "abc"
		}
		return ""
	}
	for _, tty := range []bool{true, false} {
		tty := tty
		_, err := Local{worker, func() bool { return tty }, nil}.Approve(context.Background(), req, Input{Confirm: tok, Quote: "the human said yes"})
		var e *efkerr.Error
		if !errors.As(err, &e) || e.Code != "APPROVAL_FROM_WORKER" {
			t.Fatalf("tty=%v: %v", tty, err)
		}
	}
}

func TestDevNullIsNotATTY(t *testing.T) {
	f, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	old := os.Stdin
	os.Stdin = f
	defer func() { os.Stdin = old }()
	if stdinTTY() {
		t.Fatal("/dev/null must not count as a terminal")
	}
}

// Review #297-7 (user decision): the stale message must not leak the current token.
func TestStaleDoesNotLeakToken(t *testing.T) {
	req := Request{ID: "x", What: "x", Content: []byte("v1")}
	_, err := Local{Getenv: func(string) string { return "" }, StdinTTY: func() bool { return true }}.Approve(context.Background(), req, Input{Confirm: "deadbeef"})
	if err == nil || strings.Contains(err.Error(), Token(req.Content)) {
		t.Fatalf("token leaked: %v", err)
	}
}

func TestViaApp(t *testing.T) {
	req := Request{ID: "plan:p", What: "approve plan p", Content: []byte("v1")}
	tok := Token(req.Content)
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	no := func() bool { return false }
	app := func(e map[string]string) Local { return Local{Getenv: env(e), StdinTTY: no} }
	var e *efkerr.Error
	cases := []struct {
		name string
		l    Local
		in   Input
		code string
	}{
		{"quote refused", app(nil), Input{Confirm: tok, Quote: "yes", Via: ViaApp}, "USAGE"},
		{"worker run id", app(map[string]string{"EFK_RUN_ID": "r1"}), Input{Confirm: tok, Via: ViaApp}, "APPROVAL_FROM_WORKER"},
		{"worker token", app(map[string]string{"EFK_WORKER_TOKEN": "x"}), Input{Confirm: tok, Via: ViaApp}, "APPROVAL_FROM_WORKER"},
		{"stale", app(nil), Input{Confirm: "deadbeef", Via: ViaApp}, "APPROVAL_STALE"},
		{"no token", app(nil), Input{Via: ViaApp}, "APPROVAL_CONFIRM_REQUIRED"},
		{"unknown via", app(nil), Input{Confirm: tok, Via: "web"}, "USAGE"},
	}
	for _, c := range cases {
		_, err := c.l.Approve(context.Background(), req, c.in)
		if !errors.As(err, &e) || e.Code != c.code {
			t.Errorf("%s: want %s got %v", c.name, c.code, err)
		}
	}
	p, err := app(nil).Approve(context.Background(), req, Input{Confirm: tok, Via: ViaApp})
	if err != nil || p.ApprovedVia != "app" || p.Quote != "" || p.QuoteSHA256 != "" || p.Confirm != tok {
		t.Fatalf("%v %+v", err, p)
	}
}

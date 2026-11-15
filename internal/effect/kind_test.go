package effect

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

var schemaPR = []byte(`{"type":"object","required":["pr"],"properties":{"pr":{"type":"integer"}}}`)

func noop(context.Context, string, json.RawMessage, ExecEnv) (json.RawMessage, error) {
	return nil, nil
}

func code(err error) string {
	var e *efkerr.Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func TestRegisterDuplicate(t *testing.T) {
	r := NewRegistry()
	k := Kind{Name: "git.merge_pr", Pack: "sdlc", Schema: schemaPR, Execute: noop}
	if err := r.Register(k); err != nil {
		t.Fatal(err)
	}
	if err := r.Register(k); err == nil {
		t.Fatal("want duplicate error")
	}
}

func TestFinancialNeedsReconcile(t *testing.T) {
	r := NewRegistry()
	if err := r.Register(Kind{Name: "trade.order", Reversibility: Financial, Schema: schemaPR, Execute: noop}); err == nil {
		t.Fatal("want error")
	}
}

func TestBadSchemaAndMissingExecutor(t *testing.T) {
	r := NewRegistry()
	if err := r.Register(Kind{Name: "a", Schema: []byte(`{"type":12}`), Execute: noop}); err == nil {
		t.Fatal("bad schema accepted")
	}
	if err := r.Register(Kind{Name: "b", Schema: schemaPR}); err == nil {
		t.Fatal("nil executor accepted")
	}
}

func TestValidate(t *testing.T) {
	r := NewRegistry()
	_ = r.Register(Kind{Name: "git.merge_pr", Schema: schemaPR, Execute: noop})
	if err := r.Validate("git.merge_pr", json.RawMessage(`{"pr":3}`)); err != nil {
		t.Fatal(err)
	}
	if c := code(r.Validate("git.merge_pr", json.RawMessage(`{}`))); c != "EFFECT_INVALID" {
		t.Fatalf("missing param: %q", c)
	}
	if c := code(r.Validate("git.merge_pr", json.RawMessage(`{bad`))); c != "EFFECT_INVALID" {
		t.Fatalf("bad json: %q", c)
	}
	if c := code(r.Validate("nope", json.RawMessage(`{}`))); c != "EFFECT_UNKNOWN" {
		t.Fatalf("unknown: %q", c)
	}
	if ks := r.Kinds(); len(ks) != 1 || ks[0].Name != "git.merge_pr" {
		t.Fatalf("%+v", ks)
	}
}

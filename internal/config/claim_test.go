package config

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
)

func TestClaimFields(t *testing.T) {
	blobs := eventlog.Blobs{Dir: t.TempDir()}
	c := mustParse(t, good)
	ov, _ := ParseOverrides([]string{"roles.engineer.model=openai/gpt-6"}, nil, c)
	eff, _, _ := Effective(c, c, ov)
	e, err := ClaimFields(eff, "base", ov, "engineer", blobs)
	if err != nil {
		t.Fatal(err)
	}
	r, _ := ClaimFields(eff, "base", ov, "reviewer", blobs)
	if e.Model != "openai/gpt-6" || r.Model != "claude-sonnet-5.5" || e.AppliedSHA256 != "base" || e.Role != "engineer" {
		t.Fatalf("%+v %+v", e, r)
	}
	if len(e.Overrides) != 1 || e.Overrides[0] != "flag:roles.engineer.model=openai/gpt-6" {
		t.Fatal(e.Overrides)
	}
	body, err := blobs.Get(e.ConfigSHA256)
	var back Config
	if err != nil || json.Unmarshal(body, &back) != nil || back.Roles["engineer"].Model != "openai/gpt-6" {
		t.Fatalf("blob round-trip: %v", err)
	}
	b, _ := json.Marshal(e)
	if !strings.Contains(string(b), `"applied_sha256":"base"`) || !strings.Contains(string(b), `"overrides":[`) {
		t.Fatal(string(b))
	}
}

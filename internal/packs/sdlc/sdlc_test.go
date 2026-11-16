package sdlc

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

type secrets map[string]string

func (s secrets) Get(n string) (string, error) {
	if v, ok := s[n]; ok {
		return v, nil
	}
	return "", os.ErrNotExist
}

// fakeGH writes a `gh` that records argv/env and exits with code, printing stderr.
var view = `{"baseRefName":"main","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]}`

func fakeGH(t *testing.T, code int, stderr, stdout string) string {
	t.Helper()
	bin := t.TempDir()
	rec := filepath.Join(bin, "rec")
	sh := "#!/bin/sh\nif [ \"$2\" = view ] && [ \"$7\" = baseRefName,statusCheckRollup ]; then echo '" + view + "'; exit 0; fi\nprintf '%s\\n' \"$@\" > " + rec + ".argv\nenv > " + rec + ".env\nprintf '" + stdout + "'\nprintf '" + stderr + "' >&2\nexit " + string(rune('0'+code)) + "\n"
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte(sh), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return rec
}

func reg(t *testing.T, codes map[string]string) *effect.Registry {
	t.Helper()
	r := effect.NewRegistry()
	if err := Register(r, func() map[string]string { return codes }); err != nil {
		t.Fatal(err)
	}
	r.Env.Secrets = secrets{"GH_MERGE_TOKEN": "merge-secret", "GH_PR_TOKEN": "pr-secret"}
	return r
}

const mp = `{"repo":"o/r","pr":7,"head_sha":"abc123","artifacts_sha256":"s"}`

func TestMergeRunsGHWithEFKToken(t *testing.T) {
	rec := fakeGH(t, 0, "", "merged")
	r := reg(t, nil)
	if err := r.Validate(MergeKind, json.RawMessage(mp)); err != nil {
		t.Fatal(err)
	}
	if err := r.Validate(MergeKind, json.RawMessage(`{"repo":"o/r","pr":"7"}`)); err == nil {
		t.Fatal("bad params accepted")
	}
	k, _ := r.Get(MergeKind)
	if k.Reversibility != effect.Reversible || strings.Join(k.Secrets, ",") != "GH_MERGE_TOKEN" {
		t.Fatalf("%+v", k)
	}
	out, err := k.Execute(context.Background(), "e1", json.RawMessage(mp), r.Env)
	if err != nil || !strings.Contains(string(out), `"merged":true`) {
		t.Fatal(string(out), err)
	}
	argv, _ := os.ReadFile(rec + ".argv")
	env, _ := os.ReadFile(rec + ".env")
	if string(argv) != "pr\nmerge\n7\n--repo\no/r\n--squash\n--match-head-commit\nabc123\n" {
		t.Fatalf("%q", argv)
	}
	if !strings.Contains(string(env), "GH_TOKEN=merge-secret") {
		t.Fatalf("%s", env)
	}
}

func TestMergeOutcomes(t *testing.T) {
	fakeGH(t, 1, "Pull request o/r#7 was already merged", "")
	k, _ := reg(t, nil).Get(MergeKind)
	out, err := k.Execute(context.Background(), "e1", json.RawMessage(mp), reg(t, nil).Env)
	if err != nil || !strings.Contains(string(out), `"merged_externally":true`) {
		t.Fatal(string(out), err)
	}
	fakeGH(t, 1, "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)", "")
	if _, err := k.Execute(context.Background(), "e1", json.RawMessage(mp), reg(t, nil).Env); err == nil || !strings.Contains(err.Error(), "HEAD_MOVED") {
		t.Fatal(err)
	}
	fakeGH(t, 4, "boom", "")
	r := reg(t, map[string]string{"4": "merged_externally"})
	k, _ = r.Get(MergeKind)
	if out, err := k.Execute(context.Background(), "e1", json.RawMessage(mp), r.Env); err != nil || !strings.Contains(string(out), "merged_externally") {
		t.Fatal(err)
	}
	r.Env.Secrets = secrets{}
	if _, err := k.Execute(context.Background(), "e1", json.RawMessage(mp), r.Env); err == nil || !strings.Contains(err.Error(), "MERGE_TOKEN_MISSING") {
		t.Fatal(err)
	}
}

func TestPRCreate(t *testing.T) {
	rec := fakeGH(t, 0, "", "https://github.com/o/r/pull/9\\n")
	r := reg(t, nil)
	k, _ := r.Get(PRCreateKind)
	out, err := k.Execute(context.Background(), "e2", json.RawMessage(`{"repo":"o/r","head":"f","base":"main","title":"T","body":"B"}`), r.Env)
	if err != nil || string(out) != `{"url":"https://github.com/o/r/pull/9"}` {
		t.Fatal(string(out), err)
	}
	argv, _ := os.ReadFile(rec + ".argv")
	if string(argv) != "pr\ncreate\n--repo\no/r\n--head\nf\n--base\nmain\n--title\nT\n--body\nB\n--draft\n" {
		t.Fatalf("%q", argv)
	}
}

func TestPRGatesCheck(t *testing.T) {
	c := PRGates{}
	if !c.Applies(MergeKind) || c.Applies(PRCreateKind) {
		t.Fatal("applies")
	}
	tk := board.Task{TaskID: "t1", Status: board.StatusVerifiedPass, ArtifactsSHA256: "s"}
	p := policy.Proposal{Kind: MergeKind, Params: json.RawMessage(mp), Task: tk}
	if ok, why := c.Evaluate(p, policy.Facts{}); !ok {
		t.Fatal(why)
	}
	for name, mut := range map[string]func(*policy.Proposal){
		"not verified":  func(p *policy.Proposal) { p.Task.Status = board.StatusSubmitted },
		"other result":  func(p *policy.Proposal) { p.Task.ArtifactsSHA256 = "other" },
		"baseline red":  func(p *policy.Proposal) { p.Task.LastError = "BASELINE_RED" },
		"no task":       func(p *policy.Proposal) { p.Task = board.Task{} },
		"garbage param": func(p *policy.Proposal) { p.Params = json.RawMessage(`{`) },
	} {
		q := p
		mut(&q)
		if ok, _ := c.Evaluate(q, policy.Facts{}); ok {
			t.Fatal(name)
		}
	}
}

func TestMergeReconcile(t *testing.T) {
	r := reg(t, nil)
	k, _ := r.Get(MergeKind)
	if k.Reconcile == nil {
		t.Fatal("git.merge_pr has no Reconcile")
	}
	env := r.Env
	env.Params = json.RawMessage(mp)
	rec := fakeGH(t, 0, "", `{"state":"MERGED","headRefOid":"abc123","mergeCommit":{"oid":"m1"}}`)
	done, out, err := k.Reconcile(context.Background(), "e1", env)
	if !done || err != nil || !strings.Contains(string(out), `"merged":true`) {
		t.Fatal(done, string(out), err)
	}
	argv, _ := os.ReadFile(rec + ".argv")
	if string(argv) != "pr\nview\n7\n--repo\no/r\n--json\nstate,mergeCommit,headRefOid\n" {
		t.Fatalf("%q", argv)
	}
	fakeGH(t, 0, "", `{"state":"OPEN","headRefOid":"abc123"}`)
	if _, _, err := k.Reconcile(context.Background(), "e1", env); !errors.Is(err, effect.ErrNotExecuted) {
		t.Fatal(err)
	}
	fakeGH(t, 0, "", `{"state":"MERGED","headRefOid":"other"}`)
	if done, _, err := k.Reconcile(context.Background(), "e1", env); done || err == nil {
		t.Fatal("merged at another head counted as ours")
	}
}

func TestExitCodesNeverRemapSuccess(t *testing.T) {
	codes := func() map[string]string { return map[string]string{"0": "failed", "4": "merged", "5": "head_moved"} }
	if o := classify(0, "", codes); o != "merged" {
		t.Fatalf("0 remapped to %s", o)
	}
	if o := classify(4, "", codes); o == "merged" {
		t.Fatal("non-zero remapped to merged")
	}
	if o := classify(5, "", codes); o != "head_moved" {
		t.Fatal(o)
	}
	if o := classify(1, "unknown flag --match-head-commit", nil); o != "failed" {
		t.Fatalf("usage error read as head_moved: %s", o)
	}
}

func TestPRCreateUsesOwnToken(t *testing.T) {
	rec := fakeGH(t, 0, "", "u")
	r := reg(t, nil)
	k, _ := r.Get(PRCreateKind)
	if strings.Join(k.Secrets, ",") != "GH_PR_TOKEN" {
		t.Fatal(k.Secrets)
	}
	if _, err := k.Execute(context.Background(), "e2", json.RawMessage(`{"repo":"o/r","head":"f","base":"main","title":"T"}`), r.Env); err != nil {
		t.Fatal(err)
	}
	env, _ := os.ReadFile(rec + ".env")
	if !strings.Contains(string(env), "GH_TOKEN=pr-secret") {
		t.Fatal(string(env))
	}
}

func TestMergeRefusesRedChecksAndMovedBase(t *testing.T) {
	r := reg(t, nil)
	k, _ := r.Get(MergeKind)
	bound := json.RawMessage(`{"repo":"o/r","pr":7,"head_sha":"abc123","artifacts_sha256":"s","base":"main"}`)
	old := view
	defer func() { view = old }()
	view = `{"baseRefName":"main","statusCheckRollup":[{"name":"ci","status":"IN_PROGRESS"},{"context":"x","state":"SUCCESS"}]}`
	rec := fakeGH(t, 0, "", "")
	if _, err := k.Execute(context.Background(), "e1", bound, r.Env); err == nil || !strings.Contains(err.Error(), "CHECKS_NOT_GREEN") {
		t.Fatal(err)
	}
	if _, err := os.Stat(rec + ".argv"); err == nil {
		t.Fatal("merged with red checks")
	}
	view = `{"baseRefName":"dev","statusCheckRollup":[]}`
	fakeGH(t, 0, "", "")
	if _, err := k.Execute(context.Background(), "e1", bound, r.Env); err == nil || !strings.Contains(err.Error(), "BASE_NOT_ALLOWED") {
		t.Fatal(err)
	}
}

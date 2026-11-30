package sdlc

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
)

// fakeGH writes a `gh` that records argv/env and exits with code, printing stderr.
var view = `{"baseRefName":"main","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]}`

// listOut/listCode are what the fake gh answers to `pr list`; edit (pr edit) always succeeds.
var (
	listOut  = "[]"
	listCode = 0
)

func fakeGH(t *testing.T, code int, stderr, stdout string) string {
	t.Helper()
	t.Cleanup(func() { listOut, listCode = "[]", 0 })
	bin := t.TempDir()
	rec := filepath.Join(bin, "rec")
	sh := "#!/bin/sh\nif [ \"$1\" = auth ]; then exit 0; fi\nif [ \"$1\" = pr ]; then echo \"$2\" >> " + rec + ".calls; fi\nif [ \"$2\" = list ]; then echo '" + listOut + "'; exit " + string(rune('0'+listCode)) + "; fi\nif [ \"$2\" = edit ]; then printf '%s\\n' \"$@\" > " + rec + ".edit; exit 0; fi\nif [ \"$2\" = view ] && [ \"$7\" = baseRefName,statusCheckRollup,mergeable,state,headRefOid ]; then echo '" + view + "'; exit 0; fi\nprintf '%s\\n' \"$@\" > " + rec + ".argv\nenv > " + rec + ".env\nprintf '" + stdout + "'\nprintf '" + stderr + "' >&2\nexit " + string(rune('0'+code)) + "\n"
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
	return r
}

const mp = `{"repo":"o/r","pr":7,"head_sha":"abc123","artifacts_sha256":"s"}`

func TestMergeRunsGHWithAmbientAuth(t *testing.T) {
	rec := fakeGH(t, 0, "", "merged")
	r := reg(t, nil)
	if err := r.Validate(MergeKind, json.RawMessage(mp)); err != nil {
		t.Fatal(err)
	}
	if err := r.Validate(MergeKind, json.RawMessage(`{"repo":"o/r","pr":"7"}`)); err == nil {
		t.Fatal("bad params accepted")
	}
	k, _ := r.Get(MergeKind)
	if k.Reversibility != effect.Reversible || len(k.Secrets) != 0 {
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
	if strings.Contains(string(env), "GH_TOKEN=") || !strings.Contains(string(env), "GH_PROMPT_DISABLED=1") {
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
}

func TestGHAuthMissing(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\nif [ \"$1\" = auth ]; then echo 'not logged in' >&2; exit 1; fi\ntouch "+bin+"/called\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	r := reg(t, nil)
	for _, kind := range []string{MergeKind, PRCreateKind} {
		k, _ := r.Get(kind)
		params := mp
		if kind == PRCreateKind {
			params = `{"repo":"o/r","head":"efk/f","base":"main","title":"T"}`
		}
		if _, err := k.Execute(context.Background(), "e1", json.RawMessage(params), r.Env); err == nil || !strings.Contains(err.Error(), "GH_AUTH_MISSING") {
			t.Fatal(kind, err)
		}
	}
	if _, err := os.Stat(filepath.Join(bin, "called")); err == nil {
		t.Fatal("gh mutated without auth")
	}
}

func TestPRCreate(t *testing.T) {
	rec := fakeGH(t, 0, "", "https://github.com/o/r/pull/9\\n")
	r := reg(t, nil)
	k, _ := r.Get(PRCreateKind)
	out, err := k.Execute(context.Background(), "e2", json.RawMessage(`{"repo":"o/r","head":"efk/f","base":"main","title":"T","body":"B"}`), r.Env)
	if err != nil || string(out) != `{"number":9,"url":"https://github.com/o/r/pull/9"}` {
		t.Fatal(string(out), err)
	}
	argv, _ := os.ReadFile(rec + ".argv")
	if string(argv) != "pr\ncreate\n--repo\no/r\n--head\nefk/f\n--base\nmain\n--title\nT\n--body\nB\n" {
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

func TestPRCreatePushesWorkspaceBranch(t *testing.T) {
	rec := fakeGH(t, 0, "", "https://github.com/o/r/pull/3")
	remote := t.TempDir()
	ws := t.TempDir()
	g := func(dir string, args ...string) string {
		c := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"}, args...)...)
		b, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v %s", args, err, b)
		}
		return strings.TrimSpace(string(b))
	}
	g(remote, "init", "-q", "--bare")
	g(ws, "init", "-q", "-b", "efk/feat")
	g(ws, "commit", "-q", "--allow-empty", "-m", "c")
	g(ws, "remote", "add", "origin", remote)
	head := g(ws, "rev-parse", "HEAD")
	r := reg(t, nil)
	k, _ := r.Get(PRCreateKind)
	if _, err := k.Execute(context.Background(), "e3", json.RawMessage(`{"repo":"o/r","head":"efk/feat","base":"main","title":"T","workspace":"`+ws+`","head_sha":"0000000"}`), r.Env); err == nil || !strings.Contains(err.Error(), "HEAD_MOVED") {
		t.Fatal(err)
	}
	out, err := k.Execute(context.Background(), "e3", json.RawMessage(`{"repo":"o/r","head":"efk/feat","base":"main","title":"T","workspace":"`+ws+`","head_sha":"`+head+`"}`), r.Env)
	if err != nil || !strings.Contains(string(out), `"number":3`) {
		t.Fatal(string(out), err)
	}
	if got := g(remote, "rev-parse", "refs/heads/efk/feat"); got != head {
		t.Fatalf("remote feat=%s want %s", got, head)
	}
	env, _ := os.ReadFile(rec + ".env")
	if strings.Contains(string(env), "GH_TOKEN=") {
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

func prCalls(t *testing.T, rec string) string {
	b, _ := os.ReadFile(rec + ".calls")
	return string(b)
}

func execPR(t *testing.T, head string) (string, error) {
	r := reg(t, nil)
	k, _ := r.Get(PRCreateKind)
	out, err := k.Execute(context.Background(), "e9", json.RawMessage(`{"repo":"o/r","head":"`+head+`","base":"main","title":"T2","body":"B2"}`), r.Env)
	return string(out), err
}

func TestPRCreateReusesOpenPR(t *testing.T) { // AC-1
	listOut = `[{"number":7,"url":"https://github.com/o/r/pull/7","headRefName":"efk/f","isCrossRepository":false}]`
	rec := fakeGH(t, 0, "", "")
	out, err := execPR(t, "efk/f")
	if err != nil || out != `{"number":7,"url":"https://github.com/o/r/pull/7"}` {
		t.Fatal(out, err)
	}
	if c := prCalls(t, rec); strings.Contains(c, "create") || !strings.Contains(c, "edit") {
		t.Fatal(c)
	}
	if e, _ := os.ReadFile(rec + ".edit"); string(e) != "pr\nedit\n7\n--repo\no/r\n--title\nT2\n--body\nB2\n" {
		t.Fatalf("%q", e)
	}
}

func TestPRCreateWhenNoneOpen(t *testing.T) { // AC-2
	rec := fakeGH(t, 0, "", "https://github.com/o/r/pull/9")
	if _, err := execPR(t, "efk/f"); err != nil {
		t.Fatal(err)
	}
	if c := prCalls(t, rec); strings.Count(c, "create") != 1 {
		t.Fatal(c)
	}
}

func TestPRCreateAmbiguous(t *testing.T) { // AC-3
	listOut = `[{"number":7,"url":"u7","headRefName":"efk/f","isCrossRepository":false},{"number":8,"url":"u8","headRefName":"efk/f","isCrossRepository":false}]`
	rec := fakeGH(t, 0, "", "")
	if _, err := execPR(t, "efk/f"); err == nil || !strings.Contains(err.Error(), "PR_AMBIGUOUS") {
		t.Fatal(err)
	}
	if c := prCalls(t, rec); strings.Contains(c, "create") {
		t.Fatal(c)
	}
}

func TestPRCreateIgnoresForkPR(t *testing.T) { // AC-6
	listOut = `[{"number":7,"url":"u7","headRefName":"efk/f","isCrossRepository":true}]`
	rec := fakeGH(t, 0, "", "https://github.com/o/r/pull/9")
	out, err := execPR(t, "efk/f")
	if err != nil || !strings.Contains(out, `"number":9`) || strings.Count(prCalls(t, rec), "create") != 1 {
		t.Fatal(out, err)
	}
}

func TestPRCreateRefusesNonEFKHead(t *testing.T) { // AC-7
	rec := fakeGH(t, 0, "", "")
	if _, err := execPR(t, "feature/x"); err == nil || !strings.Contains(err.Error(), "PR_HEAD_NOT_EFK") {
		t.Fatal(err)
	}
	if _, err := os.Stat(rec + ".calls"); err == nil {
		t.Fatal("gh was called")
	}
}

func TestPRCreateListFailureDoesNotCreate(t *testing.T) { // AC-8
	listCode = 1
	rec := fakeGH(t, 0, "", "")
	if _, err := execPR(t, "efk/f"); err == nil || !strings.Contains(err.Error(), "gh pr list") {
		t.Fatal(err)
	}
	if c := prCalls(t, rec); strings.Contains(c, "create") {
		t.Fatal(c)
	}
}

func TestVerdictCheckFallbacks(t *testing.T) {
	fb := map[string]string{"ci": "local-ci"}
	ciFail := `{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}`
	ciOK := `{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}`
	lc := func(state string) string { return `{"context":"local-ci","state":"` + state + `"}` }
	cases := []struct {
		name      string
		checks    string
		fb        map[string]string
		bad, pend string
	}{
		{"fallback green", ciFail + "," + lc("SUCCESS"), fb, "", ""},
		{"fallback pending", ciFail + "," + lc("PENDING"), fb, "", "ci,local-ci"},
		{"fallback failed", ciFail + "," + lc("FAILURE"), fb, "ci,local-ci", ""},
		{"fallback absent", ciFail, fb, "ci", ""},
		{"no fallbacks configured", ciFail + "," + lc("SUCCESS"), nil, "ci", ""},
		{"primary green, red fallback still blocks", ciOK + "," + lc("FAILURE"), fb, "local-ci", ""},
		{"primary green, fallback green", ciOK + "," + lc("SUCCESS"), fb, "", ""},
		{"self-map ignored, dup worst wins", ciFail + "," + ciOK, map[string]string{"ci": "ci"}, "ci", ""},
		{"chain ignored", ciFail + "," + lc("SUCCESS"), map[string]string{"ci": "local-ci", "local-ci": "x"}, "ci", ""},
		{"red independent fallback value blocks", ciOK + `,{"name":"lint","status":"COMPLETED","conclusion":"FAILURE"}`, map[string]string{"ci": "lint"}, "lint", ""},
		{"dup fallback worst instance", ciFail + "," + lc("FAILURE") + "," + lc("SUCCESS"), fb, "ci,local-ci", ""},
		{"primary pending, fallback green", `{"name":"ci","status":"IN_PROGRESS"},` + lc("SUCCESS"), fb, "", ""},
	}
	for _, c := range cases {
		var i PRInfo
		if err := json.Unmarshal([]byte(`{"statusCheckRollup":[`+c.checks+`]}`), &i); err != nil {
			t.Fatal(err)
		}
		bad, pend := i.Verdict(c.fb)
		if strings.Join(bad, ",") != c.bad || strings.Join(pend, ",") != c.pend {
			t.Errorf("%s: bad=%v pend=%v", c.name, bad, pend)
		}
		if got := strings.Join(i.NotGreenWith(c.fb), ","); got != strings.Join(append(append([]string{}, bad...), pend...), ",") {
			t.Errorf("%s: NotGreenWith=%s", c.name, got)
		}
	}
}

func TestMergeAcceptsGreenFallbackCheck(t *testing.T) {
	r := reg(t, nil)
	k, _ := r.Get(MergeKind)
	bound := json.RawMessage(`{"repo":"o/r","pr":7,"head_sha":"abc123","artifacts_sha256":"s","base":"main","check_fallbacks":{"ci":"local-ci"}}`)
	old := view
	defer func() { view = old }()
	view = `{"baseRefName":"main","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"},{"context":"local-ci","state":"SUCCESS"}]}`
	rec := fakeGH(t, 0, "", "")
	if _, err := k.Execute(context.Background(), "e1", bound, r.Env); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(rec + ".argv"); err != nil {
		t.Fatal("did not merge with green fallback")
	}
	// Without the fallback in params the same rollup still refuses.
	rec = fakeGH(t, 0, "", "")
	unbound := json.RawMessage(`{"repo":"o/r","pr":7,"head_sha":"abc123","artifacts_sha256":"s","base":"main"}`)
	if _, err := k.Execute(context.Background(), "e1", unbound, r.Env); err == nil || !strings.Contains(err.Error(), "CHECKS_NOT_GREEN") {
		t.Fatal(err)
	}
}

func TestMergeSchemaRejectsEmptyFallbackNames(t *testing.T) {
	r := reg(t, nil)
	base := `{"repo":"o/r","pr":7,"head_sha":"abc123","artifacts_sha256":"s","check_fallbacks":`
	for _, fb := range []string{`{"":"local-ci"}`, `{"ci":""}`} {
		if err := r.Validate(MergeKind, json.RawMessage(base+fb+`}`)); err == nil {
			t.Errorf("%s accepted", fb)
		}
	}
	if err := r.Validate(MergeKind, json.RawMessage(base+`{"ci":"local-ci"}}`)); err != nil {
		t.Fatal(err)
	}
}

func TestVerdictEmptyLabelNeverUsesFallback(t *testing.T) {
	var i PRInfo
	if err := json.Unmarshal([]byte(`{"statusCheckRollup":[{"context":"","state":"FAILURE"},{"context":"local-ci","state":"SUCCESS"}]}`), &i); err != nil {
		t.Fatal(err)
	}
	if bad, _ := i.Verdict(map[string]string{"": "local-ci"}); len(bad) != 1 || bad[0] != "" {
		t.Fatalf("bad=%q", bad)
	}
}

func TestViewReadsHeadRefOid(t *testing.T) {
	old := view
	defer func() { view = old }()
	view = `{"baseRefName":"main","headRefOid":"abc123","statusCheckRollup":[]}`
	fakeGH(t, 0, "", "")
	i, err := View(context.Background(), "o/r", 7)
	if err != nil || i.HeadRefOid != "abc123" || i.Base != "main" {
		t.Fatal(err, i)
	}
}

// pushFixture is a workspace on efk/feat whose origin is a bare repo; it returns the pieces.
func pushFixture(t *testing.T) (ws, remote, head string, g func(dir string, args ...string) string) {
	t.Helper()
	g = func(dir string, args ...string) string {
		c := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"}, args...)...)
		b, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v %s", args, err, b)
		}
		return strings.TrimSpace(string(b))
	}
	remote, ws = t.TempDir(), t.TempDir()
	g(remote, "init", "-q", "--bare")
	g(ws, "init", "-q", "-b", "efk/feat")
	g(ws, "commit", "-q", "--allow-empty", "-m", "c")
	g(ws, "remote", "add", "origin", remote)
	return ws, remote, g(ws, "rev-parse", "HEAD"), g
}

func pushParams(ws, head string) PRCreateParams {
	return PRCreateParams{Repo: "o/r", Head: "efk/feat", Base: "main", Title: "T", Workspace: ws, HeadSHA: head}
}

func plantHook(t *testing.T, ws, name string) string {
	t.Helper()
	marker := filepath.Join(t.TempDir(), name+".ran")
	hook := filepath.Join(ws, ".git", "hooks", name)
	if err := os.WriteFile(hook, []byte("#!/bin/sh\necho ran > '"+marker+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return marker
}

func TestPushIgnoresPlantedHooks(t *testing.T) {
	ws, remote, head, g := pushFixture(t)
	marker := plantHook(t, ws, "pre-push")
	if err := push(context.Background(), pushParams(ws, head)); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("planted pre-push hook ran")
	}
	if got := g(remote, "rev-parse", "refs/heads/efk/feat"); got != head {
		t.Fatalf("remote feat=%s want %s", got, head)
	}
}

func TestPushIgnoresPlantedPushURL(t *testing.T) {
	ws, remote, head, g := pushFixture(t)
	decoy := t.TempDir()
	g(decoy, "init", "-q", "--bare")
	g(ws, "config", "remote.origin.pushurl", decoy)
	if err := push(context.Background(), pushParams(ws, head)); err != nil {
		t.Fatal(err)
	}
	if got := g(decoy, "for-each-ref"); got != "" {
		t.Fatalf("decoy received refs: %s", got)
	}
	if got := g(remote, "rev-parse", "refs/heads/efk/feat"); got != head {
		t.Fatalf("remote feat=%s want %s", got, head)
	}
}

func TestPushRejectsBadRemoteURL(t *testing.T) {
	for name, url := range map[string]string{
		"option-like":       "--upload-pack=touch PWNED",
		"ext-option":        "-ext::sh -c touch% PWNED",
		"relative path":     "../remote.git",
		"other github repo": "git@github.com:evil/other.git",
		"other host":        "https://example.com/o/r.git",
	} {
		t.Run(name, func(t *testing.T) {
			ws, remote, head, g := pushFixture(t)
			g(ws, "config", "remote.origin.url", url)
			err := push(context.Background(), pushParams(ws, head))
			if err == nil || !strings.Contains(err.Error(), "refusing to push") {
				t.Fatalf("err %v", err)
			}
			if got := g(remote, "for-each-ref"); got != "" {
				t.Fatalf("remote received refs: %s", got)
			}
		})
	}
}

func TestPushTargetAccepts(t *testing.T) {
	for _, u := range []string{"git@github.com:o/r.git", "https://github.com/O/r", "https://github.com/o/r.git", "ssh://git@github.com/o/r.git", "/abs/path/remote.git", "file:///abs/remote.git"} {
		if got, err := pushTarget(u, "o/r"); err != nil || got != u {
			t.Fatalf("%s: %q %v", u, got, err)
		}
	}
}

func TestPushRecordsRemoteTrackingRef(t *testing.T) {
	ws, _, head, g := pushFixture(t)
	if err := push(context.Background(), pushParams(ws, head)); err != nil {
		t.Fatal(err)
	}
	if got := g(ws, "rev-parse", "refs/remotes/origin/efk/feat"); got != head {
		t.Fatalf("tracking ref %s want %s", got, head)
	}
}

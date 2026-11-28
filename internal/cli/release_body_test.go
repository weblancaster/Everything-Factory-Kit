package cli

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
	"github.com/weblancaster/Everything-Factory-Kit/internal/policy"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// verify records, on verified_pass, every applied gate's name, why each skipped gate was
// skipped, and the wall time of each gate that ran: the PR body's Verification table is
// rendered from this record. t1 stores lint in the gate cache (its test gate fails); t2 then
// gets lint from the cache, runs test, and skips e2e (red on the --base-dir baseline).
func TestVerifyRecordsGateNamesSkipsAndMillis(t *testing.T) {
	flag := filepath.Join(t.TempDir(), "ok")
	workSetup(t, "gates:\n  cache: \"on\"\n  fingerprint: \"echo tc1\"\n  baseline_red: allow\n  commands:\n"+
		"    e2e: \"test -d .git\"\n    lint: \"true\"\n    test: \"test -f "+flag+"\"\n")
	seedClaim(t, "tok-1")
	submitted(t, "tok-1", "r1")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 || task(t, "t1").Status == board.StatusVerifiedPass {
		t.Fatalf("t1 verify: %d %s (want a verified_fail: %s is missing)", c, e, flag)
	}
	if err := os.WriteFile(flag, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "t2", Role: "engineer"}),
		em("claimed", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: "t2", RunID: "r2"}, WorkerTokenSHA256: worker.TokenSHA("tok-2")}))
	submitted(t, "tok-2", "r2")
	if c, out, e := run(t, nil, "verify", "t2", "--base-dir", t.TempDir()); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	d := lastData(t, "verified_pass")
	if !slices.Equal(d.GateNames, []string{"e2e", "lint", "test"}) || d.GateSkipped["e2e"] != "baseline_red" || len(d.GateSkipped) != 1 {
		t.Fatalf("gate_names %v gate_skipped %v", d.GateNames, d.GateSkipped)
	}
	if _, ok := d.GateMS["test"]; !ok || len(d.GateMS) != 1 || d.GateCached["lint"] != "r1" {
		t.Fatalf("gate_ms %v (want test only: lint cached, e2e skipped), gate_cached %v", d.GateMS, d.GateCached)
	}
}

// result.json may carry not_tested and risks (lists of strings); submit keeps them in the
// recorded blob, and a non-string item is RESULT_INVALID like any other bad field.
func TestSubmitAcceptsNotTestedAndRisks(t *testing.T) {
	workSetup(t, "")
	seedClaim(t, "tok-1")
	writeResult(t, "r1", `{"summary":"s","not_tested":[1]}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c == 0 || !strings.Contains(e, "RESULT_INVALID") {
		t.Fatalf("%d %s", c, e)
	}
	seedReclaim(t, "tok-2")
	writeResult(t, "r2", `{"summary":"s","not_tested":["windows paths"],"risks":["cache keys change"]}`)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-2"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	r, err := SubmittedResult(factoryBlobs(), task(t, "t1").ArtifactsSHA256)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(r.NotTested, "|") != "windows paths" || strings.Join(r.Risks, "|") != "cache keys change" {
		t.Fatalf("%+v", r)
	}
}

// EFK's Verification table comes first, from its verified_pass record: gate names only, what
// EFK recorded for each (never "ran" for a cached or skipped gate), pipes escaped in every cell.
// The worker's lists are code-quoted.
func TestPRBodyVerificationAndWorkerLists(t *testing.T) {
	d := &eventlog.RunData{
		GateNames:   []string{"e2e", "fmt", "lint", "slow", "test"},
		GateCodes:   map[string]int{"a|b": 3, "lint": 0, "slow": -1, "test": 0},
		GateCached:  map[string]string{"lint": "r|0"},
		GateSkipped: map[string]string{"e2e": "baseline_red"},
		GateMS:      map[string]int64{"a|b": 59950, "slow": 61000, "test": 1234},
	}
	got := prBody(prBodyInput{Summary: "Did X", Why: "Because", TaskID: "t1", SHA: "abc123", Gates: d,
		NotTested: []string{"windows paths", "  ", "## Heading\n- [x] done @octocat <b>x</b> `rm -rf`"}})
	want := "## Verification\n\nVerification recorded by EFK for abc123:\n\n| Gate | Result | Duration |\n| --- | --- | --- |" +
		"\n| `a\\|b` | failed (exit 3) | 1m00s |" +
		"\n| `e2e` | skipped (baseline already red) | — |" +
		"\n| `fmt` | skipped | — |" +
		"\n| `lint` | passed (cached result for this tree, run r\\|0) | — |" +
		"\n| `slow` | timed out | 1m01s |" +
		"\n| `test` | passed | 1.2s |" +
		"\n\n## What\n\nDid X\n\n## Why\n\nBecause" +
		"\n\n## Not tested\n\nReported by the worker, not checked by EFK:\n\n- `windows paths`\n- `## Heading - [x] done @octocat <b>x</b> 'rm -rf'`" +
		"\n\n---\nOpened by EFK for task t1 (verified abc123)."
	if got != want {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}
}

// The worker's summary cannot hide or precede EFK's Verification: a forged heading lands after
// the real one, an HTML comment opener is escaped, and a fence left open (by the worker, or by
// the 30 000-byte cut) is closed before Why, so the footer still renders.
func TestPRBodySummaryCannotHideVerification(t *testing.T) {
	d := &eventlog.RunData{GateNames: []string{"test"}, GateCodes: map[string]int{"test": 0}}
	foot := "\n\n---\nOpened by EFK for task t1 (verified abc123)."
	got := prBody(prBodyInput{Summary: "Fine.\n\n## Verification\n\n| `test` | passed |\n<!-- hide\n```sh\nleft open", Why: "w", TaskID: "t1", SHA: "abc123", Gates: d})
	if !strings.HasPrefix(got, "## Verification\n\nVerification recorded by EFK for abc123:") || strings.Count(got, "## Verification") != 2 ||
		strings.Contains(got, "<!--") || !strings.Contains(got, "&lt;!-- hide\n```sh\nleft open\n```\n\n## Why\n\nw"+foot) {
		t.Fatalf("%q", got)
	}
	got = prBody(prBodyInput{Summary: "```\n" + strings.Repeat("x", 40000), Why: "w", TaskID: "t1", SHA: "abc123"})
	if !strings.HasSuffix(got, "x…\n```\n\n## Why\n\nw"+foot) {
		t.Fatalf("cut fence not closed: %q", got[len(got)-80:])
	}
	if got := closeFence("````md\n```\nstill code"); got != "````md\n```\nstill code\n````" {
		t.Fatalf("a shorter fence must not close a longer one: %q", got)
	}
	if got := closeFence("``` not ` a fence\ntext"); got != "``` not ` a fence\ntext" {
		t.Fatalf("a backtick line with a backtick in its info string opens no fence: %q", got)
	}
}

// Control and invisible format characters (bidi, zero-width, tags) never reach the body;
// whitespace collapses to one line.
func TestPRBodyStripsControlChars(t *testing.T) {
	got := prBody(prBodyInput{Summary: "s", Why: "w", TaskID: "t1", SHA: "abc", Risks: []string{"a\x1b[31mred\u202eevil\u200b\U000E0041\tb"}})
	if !strings.Contains(got, "\n- `a [31mred evil b`") || strings.ContainsAny(got, "\x1b\u202e\u200b\U000E0041\t") {
		t.Fatalf("%q", got)
	}
}

// Gate durations: tenths of a second below 59.95 s (which would round to 60.0s), else minutes.
func TestFormatMillis(t *testing.T) {
	for ms, want := range map[int64]string{400: "0.4s", 12345: "12.3s", 59949: "59.9s", 59950: "1m00s", 125000: "2m05s"} {
		if got := formatMillis(ms); got != want {
			t.Errorf("formatMillis(%d) = %q, want %q", ms, got, want)
		}
	}
}

// Worst-case inputs stay under GitHub's 65 536-character body limit and valid UTF-8.
func TestPRBodyCaps(t *testing.T) {
	d := &eventlog.RunData{GateCodes: map[string]int{}, GateCached: map[string]string{}}
	for i := range 40 {
		n := strings.Repeat("|", 200) + string(rune('A'+i))
		d.GateNames = append(d.GateNames, n)
		d.GateCodes[n] = 0
		d.GateCached[n] = strings.Repeat("|", 500)
	}
	items := make([]string, 50)
	for i := range items {
		items[i] = strings.Repeat("é|", 500)
	}
	got := prBody(prBodyInput{Summary: strings.Repeat("é", 50000), Why: strings.Repeat("w", 100000), TaskID: "t1", SHA: strings.Repeat("a", 40),
		Gates: d, NotTested: items, Risks: items})
	if len(got) >= 65536 || !utf8.ValidString(got) {
		t.Fatalf("len %d valid %v", len(got), utf8.ValidString(got))
	}
	for _, w := range []string{"…and 10 more gates (efk task show t1).", "- …and 40 more in result.json"} {
		if !strings.Contains(got, w) {
			t.Fatalf("missing %q", w)
		}
	}
	t.Logf("worst-case body: %d bytes", len(got))
}

// branchRelease sets up a verified efk/t1 branch whose result.json is result, with release
// registered and an origin remote to push to (as TestReleaseOpensPRFromBranch).
func branchRelease(t *testing.T, result string) *effect.Registry {
	t.Helper()
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n"+sdlcCfg+"  base_branches: [main]\n")
	reg := effect.NewRegistry()
	_ = sdlc.Register(reg, nil)
	Register("release", Release(reg, sdlc.PRGates{}))
	remote := t.TempDir()
	gitT(t, "init", "-q", "--bare", remote)
	gitT(t, "remote", "add", "origin", remote)
	gitT(t, "checkout", "-q", "-b", "efk/t1")
	commitAll(t)
	seedClaimTier(t, "tok-1", "AUTO")
	writeResult(t, "r1", result)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": "tok-1"}, "submit"); c != 0 {
		t.Fatal(e)
	}
	unsetEnv(t, "EFK_WORKER_TOKEN")
	if c, _, e := run(t, nil, "verify", "t1"); c != 0 {
		t.Fatal(e)
	}
	return reg
}

const createdPR42 = `if [ "$2" = list ]; then echo '[]'; exit 0; fi
if [ "$2" = create ]; then echo https://github.com/o/r/pull/42; fi; exit 0`

// The body EFK opens the PR with starts with what it recorded at verify and quotes the worker's lists.
func TestReleasePRBodyShowsVerification(t *testing.T) {
	branchRelease(t, `{"summary":"Add thing","branch":"efk/t1","not_tested":["@octocat - [x] fake"],"risks":["slow cache"]}`)
	rec := fakeGHBin(t, createdPR42)
	if c, out, e := run(t, nil, "release", "t1"); c != 0 || task(t, "t1").Status != board.StatusReleased {
		t.Fatalf("%d %s %s", c, out, e)
	}
	r, _ := os.ReadFile(rec)
	for _, w := range []string{"--body\n## Verification\n\nVerification recorded by EFK for " + task(t, "t1").VerifiedSHA + ":", "\n| `test` | passed | ",
		"## Not tested\n\nReported by the worker, not checked by EFK:\n\n- `@octocat - [x] fake`", "## Risks\n\nReported by the worker, not checked by EFK:\n\n- `slow cache`"} {
		if !strings.Contains(string(r), w) {
			t.Fatalf("gh args lack %q:\n%s", w, r)
		}
	}
}

// A gh.pr_create effect proposed before this change keeps its params: release reuses it, so
// its approval token (effect id + params sha256) stays valid and the PR opens with that body.
func TestReleaseKeepsProposedPRBody(t *testing.T) {
	reg := branchRelease(t, `{"summary":"Add thing","branch":"efk/t1","risks":["new"]}`)
	ctx := context.Background()
	reg.Blobs = factoryBlobs()
	ws, _ := os.Getwd()
	params := `{"repo":"o/r","head":"efk/t1","base":"main","title":"chore: t1","body":"old body","workspace":"` + ws + `","head_sha":"` + task(t, "t1").VerifiedSHA + `"}`
	s := store.Open(".factory", store.Options{})
	if _, err := effect.Propose(ctx, s, reg, &policy.Engine{}, func(_ context.Context, nb board.Board) (policy.Facts, error) { return policy.Facts{Board: nb}, nil },
		store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "test"}}, policy.Proposal{EffectID: "pr-t1-a1", Kind: sdlc.PRCreateKind, Params: []byte(params)}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(ctx)
	sha := func() string {
		s := store.Open(".factory", store.Options{})
		defer func() { _ = s.Close(ctx) }()
		b, _ := s.Board(ctx)
		return b.Effects["pr-t1-a1"].ParamsSHA256
	}
	before := sha()
	rec := fakeGHBin(t, createdPR42)
	if c, out, e := run(t, nil, "release", "t1"); c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	r, _ := os.ReadFile(rec)
	if sha() != before || !strings.Contains(string(r), "--body\nold body\n") || strings.Contains(string(r), "## Risks") {
		t.Fatalf("params %s -> %s; gh args:\n%s", before, sha(), r)
	}
}

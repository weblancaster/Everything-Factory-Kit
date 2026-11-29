package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

// fakePublishGH records every gh call and answers like GitHub does for a fresh fork.
type fakePublishGH struct {
	login     string
	calls     [][]string
	stdins    []string
	forkOK    bool   // repos/<login>/efk-packs exists as a fork
	notFork   bool   // repos/<login>/efk-packs exists and is not a fork
	syncFails int    // merge-upstream fails this many times first
	owner     string // author of packs/<id>/pack.json on the registry's main ("" = no such pack)
	failStep  string
}

func (f *fakePublishGH) run(_ context.Context, stdin []byte, args ...string) (string, error) {
	f.calls = append(f.calls, args)
	f.stdins = append(f.stdins, string(stdin))
	j := strings.Join(args, " ")
	if f.failStep != "" && strings.Contains(j, f.failStep) {
		return "", errors.New("HTTP 500: boom")
	}
	switch {
	case j == "auth status":
		return "", nil
	case j == "api user --jq .login":
		return f.login + "\n", nil
	case strings.HasPrefix(j, "api repos/"+f.login+"/efk-packs --jq .fork"):
		if f.notFork {
			return "false\n", nil
		}
		if f.forkOK {
			return "true\n", nil
		}
		return "", errors.New("HTTP 404: Not Found")
	case strings.Contains(j, "repos/weblancaster/efk-packs/contents/") && strings.HasSuffix(j, "--jq .content"):
		if f.owner == "" {
			return "", errors.New("HTTP 404: Not Found (https://api.github.com/...)")
		}
		b := base64.StdEncoding.EncodeToString([]byte(`{"schema": 1, "author": "` + f.owner + `"}`))
		return b[:8] + "\n" + b[8:] + "\n", nil // GitHub wraps base64 content
	case strings.HasPrefix(j, "repo fork"):
		f.forkOK = true
		return "", nil
	case strings.Contains(j, "merge-upstream"):
		if f.syncFails > 0 {
			f.syncFails--
			return "", errors.New("HTTP 404: Not Found")
		}
		return "{}", nil
	case strings.HasSuffix(j, "git/ref/heads/main --jq .object.sha"):
		return "abc123\n", nil
	case strings.Contains(j, "git/refs"):
		return "{}", nil
	case strings.Contains(j, "contents/") && strings.Contains(j, "?ref="):
		return "", errors.New("HTTP 404: Not Found")
	case strings.Contains(j, "-X PUT"):
		return "{}", nil
	case strings.HasPrefix(j, "pr create"):
		return "https://github.com/weblancaster/efk-packs/pull/7\n", nil
	}
	return "", errors.New("unexpected gh " + j)
}

func withPublishGH(t *testing.T, f *fakePublishGH) {
	t.Helper()
	oldGH, oldSleep, oldNow := packGH, packSleep, packNow
	packGH, packSleep, packNow = f.run, func(time.Duration) {}, func() time.Time { return time.Unix(1700000000, 0) }
	t.Cleanup(func() { packGH, packSleep, packNow = oldGH, oldSleep, oldNow })
}

func TestPackPublishForksAndOpensPR(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("pack.json", []byte(packJSON), 0o644)
	f := &fakePublishGH{login: "alice", syncFails: 2}
	withPublishGH(t, f)
	c, out, e := run(t, map[string]string{"EFK_WORKER_TOKEN": unset, "EFK_RUN_ID": unset}, "pack", "publish", "pack.json")
	if c != 0 || !strings.Contains(out, `"pr_url":"https://github.com/weblancaster/efk-packs/pull/7"`) || !strings.Contains(out, `"branch":"pack-weekly-newsletter-1700000000"`) {
		t.Fatalf("publish: %d %s %s\ncalls: %v", c, out, e, f.calls)
	}
	var put struct{ Message, Content, Branch, Sha string }
	var prArgs []string
	for i, a := range f.calls {
		j := strings.Join(a, " ")
		if strings.Contains(j, "-X PUT repos/alice/efk-packs/contents/packs/weekly-newsletter/pack.json") {
			_ = json.Unmarshal([]byte(f.stdins[i]), &put)
		}
		if a[0] == "pr" {
			prArgs = a
		}
	}
	raw, _ := base64.StdEncoding.DecodeString(put.Content)
	if put.Branch != "pack-weekly-newsletter-1700000000" || put.Sha != "" || !strings.Contains(string(raw), `"author": "alice"`) {
		t.Fatalf("put = %+v\n%s", put, raw)
	}
	if strings.Join(prArgs, " ") != "pr create --repo weblancaster/efk-packs --head alice:pack-weekly-newsletter-1700000000 --base main --title pack: weekly-newsletter (Weekly newsletter) --body "+prArgs[len(prArgs)-1] {
		t.Fatalf("pr args = %q", prArgs)
	}
}

func TestPackPublishFailures(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("pack.json", []byte(packJSON), 0o644)
	env := map[string]string{"EFK_WORKER_TOKEN": unset, "EFK_RUN_ID": unset}
	for name, tc := range map[string]struct {
		f    *fakePublishGH
		want string
	}{
		"no auth":     {&fakePublishGH{login: "alice", failStep: "auth status"}, "GH_AUTH_MISSING"},
		"sync stuck":  {&fakePublishGH{login: "alice", syncFails: 9}, "MARKET_PUBLISH_FAILED"},
		"put fails":   {&fakePublishGH{login: "alice", failStep: "-X PUT"}, "write packs/weekly-newsletter/pack.json: HTTP 500: boom"},
		"not a fork":  {&fakePublishGH{login: "alice", notFork: true}, "alice/efk-packs exists and is not a fork"},
		"owner no PR": {&fakePublishGH{login: "weblancaster", failStep: "pr create"}, "open the pull request"},
		"id taken":    {&fakePublishGH{login: "alice", owner: "bob"}, "pack id weekly-newsletter belongs to @bob; pick another id"},
		"read fails":  {&fakePublishGH{login: "alice", failStep: "--jq .content"}, "read packs/weekly-newsletter on weblancaster/efk-packs: HTTP 500: boom"},
	} {
		t.Run(name, func(t *testing.T) {
			withPublishGH(t, tc.f)
			c, _, e := run(t, env, "pack", "publish", "pack.json")
			if c == 0 || !strings.Contains(e, tc.want) {
				t.Fatalf("got %d %s, want %s", c, e, tc.want)
			}
		})
	}
	// The registry owner publishes from a branch of the registry itself: no fork, no sync.
	f := &fakePublishGH{login: "weblancaster"}
	withPublishGH(t, f)
	if c, _, e := run(t, env, "pack", "publish", "pack.json"); c != 0 {
		t.Fatalf("owner: %d %s", c, e)
	}
	for _, a := range f.calls {
		if j := strings.Join(a, " "); strings.Contains(j, "fork") || strings.Contains(j, "merge-upstream") || strings.Contains(j, "--head weblancaster:") {
			t.Fatalf("owner publish must not fork, sync or use a cross-repo head: %s", j)
		}
	}
}

func TestPackPublishValidatesBeforeGH(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("bad.json", []byte(strings.Replace(packJSON, `"Weekly newsletter"`, `""`, 1)), 0o644)
	f := &fakePublishGH{login: "alice"}
	withPublishGH(t, f)
	if c, _, e := run(t, map[string]string{"EFK_WORKER_TOKEN": unset, "EFK_RUN_ID": unset}, "pack", "publish", "bad.json"); c == 0 || !strings.Contains(e, "MARKET_PACK_INVALID") {
		t.Fatalf("%d %s", c, e)
	}
	if len(f.calls) != 0 {
		t.Fatalf("an invalid pack must not reach gh: %v", f.calls)
	}
}

func TestPackPublishUpdatesOwnPack(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("pack.json", []byte(packJSON), 0o644)
	f := &fakePublishGH{login: "alice", owner: "Alice", forkOK: true}
	withPublishGH(t, f)
	if c, out, e := run(t, map[string]string{"EFK_WORKER_TOKEN": unset, "EFK_RUN_ID": unset}, "pack", "publish", "pack.json"); c != 0 || !strings.Contains(out, `"pr_url"`) {
		t.Fatalf("own pack: %d %s %s", c, out, e)
	}
	for _, a := range f.calls {
		if a[0] == "repo" {
			t.Fatal("an existing fork must not be forked again")
		}
	}
}

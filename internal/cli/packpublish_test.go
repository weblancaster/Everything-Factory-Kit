package cli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeRelay records each POST and answers with a fixed status and body.
type fakeRelay struct {
	status int
	body   string
	err    error
	urls   []string
	bodies []map[string]any
}

func (f *fakeRelay) post(_ context.Context, url string, body []byte) (int, []byte, error) {
	f.urls = append(f.urls, url)
	var m map[string]any
	_ = json.Unmarshal(body, &m)
	f.bodies = append(f.bodies, m)
	return f.status, []byte(f.body), f.err
}

func withRelay(t *testing.T, f *fakeRelay) {
	t.Helper()
	old := packPost
	packPost = f.post
	t.Cleanup(func() { packPost = old })
}

// publishEnv isolates the key file: pack-keys.json lands beside $EFK_FACTORIES.
func publishEnv(t *testing.T) (map[string]string, string) {
	t.Helper()
	dir := t.TempDir()
	return map[string]string{"EFK_WORKER_TOKEN": unset, "EFK_RUN_ID": unset, "EFK_FACTORIES": filepath.Join(dir, "factories.json")},
		filepath.Join(dir, "pack-keys.json")
}

const relayOK = `{"pr_url":"https://github.com/weblancaster/efk-packs/pull/7","id":"weekly-newsletter","updated":false}`

func TestPackPublishSendsPackAndKeyToRelay(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("pack.json", []byte(packJSON), 0o644)
	env, keys := publishEnv(t)
	f := &fakeRelay{status: 200, body: relayOK}
	withRelay(t, f)
	c, out, e := run(t, env, "pack", "publish", "pack.json", "--contact", "x:alice_b")
	if c != 0 || !strings.Contains(out, `"pr_url":"https://github.com/weblancaster/efk-packs/pull/7"`) ||
		!strings.Contains(out, `"author":{"kind":"x","value":"alice_b"}`) || !strings.Contains(out, `"key_file":"`+keys+`"`) {
		t.Fatalf("publish: %d %s %s", c, out, e)
	}
	if len(f.urls) != 1 || f.urls[0] != "https://everythingfactory.io/api/packs" {
		t.Fatalf("urls = %v", f.urls)
	}
	key, _ := f.bodies[0]["edit_key"].(string)
	pack, _ := f.bodies[0]["pack"].(map[string]any)
	if len(key) != 64 || pack["id"] != "weekly-newsletter" || pack["edit_key_sha256"] != nil {
		t.Fatalf("body = %v", f.bodies[0])
	}
	if a, _ := pack["author"].(map[string]any); a["kind"] != "x" || a["value"] != "alice_b" {
		t.Fatalf("author = %v", pack["author"])
	}
	st, err := os.Stat(keys)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("key file: %v %v", st, err)
	}
	b, _ := os.ReadFile(keys)
	if !strings.Contains(string(b), `"weekly-newsletter": "`+key+`"`) {
		t.Fatalf("key file = %s", b)
	}
	// Sharing again reuses the saved key, so the relay can update the pack.
	if c, _, e := run(t, env, "pack", "publish", "pack.json", "--contact", "x:alice_b"); c != 0 {
		t.Fatalf("second publish: %d %s", c, e)
	}
	if f.bodies[1]["edit_key"] != key {
		t.Fatal("second publish must send the saved key")
	}
}

func TestPackPublishUsesTheFileAuthor(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	withAuthor := strings.Replace(packJSON, `"schema": 2,`, `"schema": 2, "author": {"kind": "website", "value": "https://alice.dev"},`, 1)
	_ = os.WriteFile("pack.json", []byte(withAuthor), 0o644)
	env, _ := publishEnv(t)
	f := &fakeRelay{status: 200, body: relayOK}
	withRelay(t, f)
	if c, out, e := run(t, env, "pack", "publish", "--stdin"); c == 0 || out != "" {
		t.Fatalf("--stdin with no input must fail: %d %s %s", c, out, e)
	}
	if c, out, e := run(t, env, "pack", "publish", "pack.json"); c != 0 || !strings.Contains(out, `"author":{"kind":"website","value":"https://alice.dev"}`) {
		t.Fatalf("file author: %d %s %s", c, out, e)
	}
}

func TestPackPublishFailures(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("pack.json", []byte(packJSON), 0o644)
	for name, tc := range map[string]struct {
		args []string
		f    *fakeRelay
		code string
		msg  string // substring of the error message
		sent bool   // the relay was called
	}{
		"no contact":   {nil, &fakeRelay{status: 200, body: relayOK}, "MARKET_PACK_INVALID", "author: required", false},
		"bad contact":  {[]string{"--contact", "mastodon:alice"}, &fakeRelay{status: 200, body: relayOK}, "MARKET_PACK_INVALID", "--contact must be github:<login>", false},
		"offline":      {[]string{"--contact", "github:alice"}, &fakeRelay{err: errors.New("dial tcp: no route")}, "MARKET_UNREACHABLE", "https://everythingfactory.io/api/packs: dial tcp: no route", true},
		"key mismatch": {[]string{"--contact", "github:alice"}, &fakeRelay{status: 403, body: `{"error_code":"MARKET_KEY_MISMATCH","message":"pack id weekly-newsletter was shared with another edit key"}`}, "MARKET_KEY_MISMATCH", "pack id weekly-newsletter was shared with another edit key", true},
		"relay 400":    {[]string{"--contact", "github:alice"}, &fakeRelay{status: 400, body: `{"error_code":"MARKET_PACK_INVALID","message":"id must match"}`}, "MARKET_PACK_INVALID", "relay: id must match", true},
		"queue full":   {[]string{"--contact", "github:alice"}, &fakeRelay{status: 503, body: `{"error_code":"MARKET_PUBLISH_FAILED","message":"The review queue is full; try again tomorrow."}`}, "MARKET_PUBLISH_FAILED", "relay HTTP 503: The review queue is full; try again tomorrow.", true},
		"html 502":     {[]string{"--contact", "github:alice"}, &fakeRelay{status: 502, body: `<html>Bad Gateway</html>`}, "MARKET_PUBLISH_FAILED", "relay HTTP 502: Bad Gateway", true},
		"200 no url":   {[]string{"--contact", "github:alice"}, &fakeRelay{status: 200, body: `{}`}, "MARKET_PUBLISH_FAILED", "relay HTTP 200: OK", true},
	} {
		t.Run(name, func(t *testing.T) {
			env, _ := publishEnv(t)
			withRelay(t, tc.f)
			c, _, e := run(t, env, append([]string{"pack", "publish", "pack.json"}, tc.args...)...)
			var got struct {
				Code    string `json:"error_code"`
				Message string `json:"message"`
			}
			_ = json.Unmarshal([]byte(strings.TrimSpace(e)), &got)
			if c == 0 || got.Code != tc.code || !strings.Contains(got.Message, tc.msg) {
				t.Fatalf("got %d %s, want %s containing %q", c, e, tc.code, tc.msg)
			}
			if (len(tc.f.urls) > 0) != tc.sent {
				t.Fatalf("relay called %d times, want sent=%v", len(tc.f.urls), tc.sent)
			}
		})
	}
}

func TestPackPublishValidatesBeforeTheRelay(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("bad.json", []byte(strings.Replace(packJSON, `"Weekly newsletter"`, `""`, 1)), 0o644)
	env, keys := publishEnv(t)
	f := &fakeRelay{status: 200, body: relayOK}
	withRelay(t, f)
	if c, _, e := run(t, env, "pack", "publish", "bad.json", "--contact", "github:alice"); c == 0 || !strings.Contains(e, "MARKET_PACK_INVALID") {
		t.Fatalf("%d %s", c, e)
	}
	if len(f.urls) != 0 {
		t.Fatal("an invalid pack must not reach the relay")
	}
	if _, err := os.Stat(keys); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("an invalid pack must not create an edit key")
	}
}

func TestPackPublishRefusesACorruptKeyFile(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("pack.json", []byte(packJSON), 0o644)
	for name, content := range map[string]string{
		"not json":     "not json",
		"short key":    `{"version":1,"keys":{"weekly-newsletter":"abc"}}`,
		"upper hex":    `{"version":1,"keys":{"weekly-newsletter":"` + strings.Repeat("AB", 32) + `"}}`,
		"other id bad": `{"version":1,"keys":{"other":" ` + strings.Repeat("ab", 32) + `"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			env, keys := publishEnv(t)
			_ = os.WriteFile(keys, []byte(content), 0o600)
			f := &fakeRelay{status: 200, body: relayOK}
			withRelay(t, f)
			if c, _, e := run(t, env, "pack", "publish", "pack.json", "--contact", "github:alice"); c == 0 || !strings.Contains(e, "is not a pack key file") {
				t.Fatalf("%d %s", c, e)
			}
			if len(f.urls) != 0 {
				t.Fatal("no relay call without a valid key file")
			}
			if b, _ := os.ReadFile(keys); string(b) != content {
				t.Fatalf("the key file was rewritten: %s", b)
			}
		})
	}
}

func TestPackPublishForgetsANewKeyTheRelayRefused(t *testing.T) {
	Register("pack", Pack)
	t.Chdir(t.TempDir())
	_ = os.WriteFile("pack.json", []byte(packJSON), 0o644)
	for name, f := range map[string]*fakeRelay{
		"taken id": {status: 403, body: `{"error_code":"MARKET_KEY_MISMATCH","message":"pack id weekly-newsletter was shared with another edit key"}`},
		"invalid":  {status: 400, body: `{"error_code":"MARKET_PACK_INVALID","message":"pack: unknown key"}`},
	} {
		t.Run(name, func(t *testing.T) {
			env, keys := publishEnv(t)
			old := `{"version":1,"keys":{"other-pack":"` + strings.Repeat("cd", 32) + `"}}`
			_ = os.WriteFile(keys, []byte(old), 0o600)
			withRelay(t, f)
			if c, _, _ := run(t, env, "pack", "publish", "pack.json", "--contact", "github:alice"); c == 0 {
				t.Fatal("publish must fail")
			}
			b, _ := os.ReadFile(keys)
			if strings.Contains(string(b), "weekly-newsletter") || !strings.Contains(string(b), strings.Repeat("cd", 32)) {
				t.Fatalf("key file = %s; want the new key gone and the old one kept", b)
			}
		})
	}
	// A key that existed before the call is kept even when the relay refuses it.
	env, keys := publishEnv(t)
	mine := `{"version":1,"keys":{"weekly-newsletter":"` + strings.Repeat("ef", 32) + `"}}`
	_ = os.WriteFile(keys, []byte(mine), 0o600)
	withRelay(t, &fakeRelay{status: 403, body: `{"error_code":"MARKET_KEY_MISMATCH","message":"x"}`})
	_, _, _ = run(t, env, "pack", "publish", "pack.json", "--contact", "github:alice")
	if b, _ := os.ReadFile(keys); !strings.Contains(string(b), strings.Repeat("ef", 32)) {
		t.Fatalf("an existing key must survive a refusal: %s", b)
	}
	// A 5xx keeps a new key: the relay may have written the pack.
	env2, keys2 := publishEnv(t)
	withRelay(t, &fakeRelay{status: 502, body: `{"error_code":"MARKET_PUBLISH_FAILED","message":"GitHub open pull request: HTTP 500"}`})
	_, _, _ = run(t, env2, "pack", "publish", "pack.json", "--contact", "github:alice")
	if b, _ := os.ReadFile(keys2); !strings.Contains(string(b), "weekly-newsletter") {
		t.Fatalf("a 5xx must keep the new key: %s", b)
	}
}

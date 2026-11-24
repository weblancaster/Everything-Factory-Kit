package worker

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"
)

// fakeToken builds a token-shaped string at run time (no literal secret in the source).
func fakeToken(prefix string, n int) string {
	const alnum = "aB3dE5gH7jK9mN1pQ2"
	var b strings.Builder
	b.WriteString(prefix)
	for i := 0; i < n; i++ {
		b.WriteByte(alnum[i%len(alnum)])
	}
	return b.String()
}

// Every GitHub token prefix is redacted, not only classic ghp_ PATs: OAuth (gho_), user-to-server
// (ghu_), server-to-server (ghs_), refresh (ghr_) and fine-grained PATs (github_pat_).
func TestRedactGitHubTokenPrefixes(t *testing.T) {
	fine := "github_pat_" + fakeToken("", 22) + "_" + fakeToken("", 59)
	toks := map[string]string{"ghp_": fakeToken("ghp_", 36), "gho_": fakeToken("gho_", 36), "ghs_": fakeToken("ghs_", 36),
		"ghu_": fakeToken("ghu_", 36), "ghr_": fakeToken("ghr_", 36), "github_pat_": fine}
	for prefix, tok := range toks {
		got := Redact("using " + tok + " now\n")
		if got != "using [REDACTED] now\n" {
			t.Errorf("%s: %q", prefix, got)
		}
	}
	// oauth_token: has no word boundary before "token", so only the token pattern can catch it.
	line := "    oauth_token: " + toks["gho_"] + "\n"
	if got := Redact(line); got != "    oauth_token: [REDACTED]\n" {
		t.Errorf("hosts.yml line: %q", got)
	}
	// Not a GitHub prefix: left alone.
	other := fakeToken("ghq_", 36)
	if got := Redact(other); got != other {
		t.Errorf("ghq_ changed: %q", got)
	}
}

// The same patterns apply to streamed worker and gate output (pump redacts every line).
func TestRunRedactsGitHubTokens(t *testing.T) {
	skipWindows(t)
	var log bytes.Buffer
	gho, fine := fakeToken("gho_", 36), "github_pat_"+fakeToken("", 82)
	sh := "echo 'oauth_token: " + gho + "'; echo " + fine + " >&2"
	if _, err := Run(context.Background(), Spec{Shell: sh, Log: &log, Timeout: 10 * time.Second}); err != nil {
		t.Fatal(err)
	}
	s := log.String()
	if strings.Contains(s, gho) || strings.Contains(s, fine) || strings.Count(s, "[REDACTED]") != 2 || !strings.Contains(s, "oauth_token: [REDACTED]") {
		t.Fatalf("%q", s)
	}
}

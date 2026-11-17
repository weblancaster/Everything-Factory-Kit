package design_test

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"testing"
)

var (
	rootBlock = regexp.MustCompile(`:root\{([^}]*)\}`)
	decl      = regexp.MustCompile(`--([a-z0-9-]+):([^;}]+)`)
)

func repoRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate test file")
	}
	return filepath.Dir(filepath.Dir(file))
}

// rootTokens parses the first :root{…} block of a CSS file.
func rootTokens(t *testing.T, rel string) map[string]string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(repoRoot(t), rel))
	if err != nil {
		t.Fatal(err)
	}
	m := rootBlock.FindSubmatch(b)
	if m == nil {
		t.Fatalf("%s: no :root{} block", rel)
	}
	out := map[string]string{}
	for _, d := range decl.FindAllSubmatch(m[1], -1) {
		out[string(d[1])] = string(d[2])
	}
	return out
}

// Every token the site re-declares must exist in design/tokens.css with an identical value.
func TestSiteTokensMatchCore(t *testing.T) {
	core := rootTokens(t, "design/tokens.css")
	site := rootTokens(t, "site/styles.css")
	if len(site) == 0 {
		t.Fatal("site/styles.css declares no tokens")
	}
	for name, v := range site {
		cv, ok := core[name]
		if !ok {
			t.Errorf("site/styles.css --%s is not a core token", name)
			continue
		}
		if cv != v {
			t.Errorf("--%s drift: site %q != design/tokens.css %q", name, v, cv)
		}
	}
}

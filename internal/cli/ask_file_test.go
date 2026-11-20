package cli

import (
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
)

func askSetup(t *testing.T) {
	t.Helper()
	plannerSetup(t, plannerScript)
	t.Cleanup(func() { askStdin = os.Stdin })
}

func TestAskFromStdin(t *testing.T) {
	askSetup(t)
	askStdin = strings.NewReader("add a hello file\n\nwith two lines")
	c, out, e := run(t, nil, "ask", "--file", "-", "--id", "hello")
	if c != 0 || !strings.Contains(out, `"ask-hello.plan"`) {
		t.Fatal(out, e)
	}
	d := askDesc(t, "ask-hello")
	if !strings.Contains(d, "add a hello file") || !strings.Contains(d, "with two lines") {
		t.Fatal(d)
	}
}

func TestAskFromFile(t *testing.T) {
	askSetup(t)
	_ = os.WriteFile("req.md", []byte("build the thing\nplease"), 0o644)
	if c, out, e := run(t, nil, "ask", "--file", "req.md", "--id", "hello"); c != 0 {
		t.Fatal(out, e)
	}
	if d := askDesc(t, "ask-hello"); !strings.Contains(d, "build the thing\nplease") {
		t.Fatal(d)
	}
}

func TestAskFileAndArgRejected(t *testing.T) {
	askSetup(t)
	askStdin = strings.NewReader("x")
	for _, args := range [][]string{{"ask", "x", "--file", "-"}, {"ask", "--file", "-", "x"}, {"ask"}, {"ask", "   "}} {
		if c, _, e := run(t, nil, args...); c == 0 || !strings.Contains(e, "USAGE") {
			t.Fatal(args, e)
		}
	}
}

func TestAskFileTooLargeOrEmpty(t *testing.T) {
	askSetup(t)
	askStdin = strings.NewReader(strings.Repeat("a", 64<<10+1))
	if c, _, e := run(t, nil, "ask", "--file", "-", "--id", "big"); c == 0 || !strings.Contains(e, "ASK_INVALID") {
		t.Fatal(e)
	}
	askStdin = strings.NewReader(" \n\t ")
	if c, _, e := run(t, nil, "ask", "--file", "-", "--id", "ws"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatal(e)
	}
	askStdin = strings.NewReader("bad \xff utf8")
	if c, _, e := run(t, nil, "ask", "--file", "-", "--id", "u"); c == 0 || !strings.Contains(e, "ASK_INVALID") {
		t.Fatal(e)
	}
	if c, _, e := run(t, nil, "ask", "--file", "does-not-exist.md"); c == 0 || !strings.Contains(e, "ASK_INVALID") {
		t.Fatal(e)
	}
	if b := boardOf(t); b.Plans["ask-big"] != nil || b.Plans["ask-ws"] != nil || b.Plans["ask-u"] != nil {
		t.Fatal("queued on invalid input")
	}
}

func TestAskNearCapParses(t *testing.T) {
	askSetup(t)
	askStdin = strings.NewReader(strings.Repeat("é", (64<<10)/2))
	if c, out, e := run(t, nil, "ask", "--file", "-", "--id", "near"); c != 0 {
		t.Fatal(out, e)
	}
	d := askDesc(t, "ask-near")
	if _, err := plan.Parse("p.yaml", []byte(`{"id":"x","tasks":[{"id":"a","role":"engineer","description":`+jsonQuote(d)+`}]}`), "engineer"); err != nil {
		t.Fatal(err)
	}
}

func TestAskBadIdRejected(t *testing.T) {
	askSetup(t)
	if c, _, e := run(t, nil, "ask", "x", "--id", "a:b"); c == 0 || !strings.Contains(e, "USAGE") {
		t.Fatal(e)
	}
	if boardOf(t).Plans["ask-a:b"] != nil {
		t.Fatal("queued")
	}
}

func TestAskEmptySlugFallsBack(t *testing.T) {
	askSetup(t)
	c, out, e := run(t, nil, "ask", "???")
	if c != 0 || !regexp.MustCompile(`"ask-request-[0-9a-f]{8}\.plan"`).MatchString(out) {
		t.Fatal(out, e)
	}
	if c, _, e := run(t, nil, "ask", "  ???  "); c == 0 || !strings.Contains(e, "PLAN_EXISTS") {
		t.Fatal("same text should hit PLAN_EXISTS", e)
	}
	if c, out, e := run(t, nil, "ask", "日本語"); c != 0 || !strings.Contains(out, "ask-request-") {
		t.Fatal(out, e)
	}
}

func jsonQuote(s string) string { b, _ := json.Marshal(s); return string(b) }

// askDesc returns every string in `plan show <id>` joined, so the planning task description can be checked.
func askDesc(t *testing.T, id string) string {
	t.Helper()
	Register("plan", Plan(nil))
	_, out, e := run(t, nil, "plan", "show", id)
	var v any
	if err := json.Unmarshal([]byte(out), &v); err != nil {
		t.Fatal(out, e)
	}
	var b strings.Builder
	var walk func(any)
	walk = func(x any) {
		switch x := x.(type) {
		case string:
			b.WriteString(x + "\n")
		case []any:
			for _, y := range x {
				walk(y)
			}
		case map[string]any:
			for _, y := range x {
				walk(y)
			}
		}
	}
	walk(v)
	return b.String()
}

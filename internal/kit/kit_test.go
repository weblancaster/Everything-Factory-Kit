package kit

import (
	"strings"
	"testing"
	"testing/fstest"
)

func TestCatalogValid(t *testing.T) {
	c := Catalog()
	if len(c) < 10 {
		t.Fatalf("catalogue has %d entries", len(c))
	}
	for _, d := range []string{"sdlc", "trading", "marketing"} {
		n := 0
		for _, e := range c {
			if has(e.Domains, d) {
				n++
			}
		}
		if n == 0 {
			t.Errorf("no seed entry for %s", d)
		}
	}
}

func TestLoadRejects(t *testing.T) {
	for name, y := range map[string]string{
		"unknown field": "id: a\ntype: cli\nstages: [PLAN]\ntrust: official\nsource: s\nprovides: [x]\nwhy: w\nbogus: 1\n",
		"bad type":      "id: a\ntype: x\nstages: [PLAN]\ntrust: official\nsource: s\nprovides: [x]\nwhy: w\n",
		"bad stage":     "id: a\ntype: cli\nstages: [SHIP]\ntrust: official\nsource: s\nprovides: [x]\nwhy: w\n",
		"id mismatch":   "id: b\ntype: cli\nstages: [PLAN]\ntrust: official\nsource: s\nprovides: [x]\nwhy: w\n",
	} {
		if _, err := load(fstest.MapFS{"catalog/a.yaml": {Data: []byte(y)}}); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// The M7 rule: adding the Robinhood MCP gives an analyst read tools only, never trade.order.
func TestEffectGatedToolsNeverReachWorkers(t *testing.T) {
	e, err := Find("robinhood-trading-mcp")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(e.WorkerTools(), ","); got != "market.quotes,account.read" {
		t.Fatalf("worker tools %q", got)
	}
	for _, stage := range []string{"PLAN", "PRODUCE", "RELEASE"} {
		for _, s := range WorkerServers([]string{"robinhood-trading-mcp"}, stage) {
			argv := s.Command + " " + strings.Join(s.Args, " ")
			if strings.Contains(argv, "trade.order") || (e.KernelMCP != nil && argv == e.KernelMCP.Command+" "+strings.Join(e.KernelMCP.Args, " ")) {
				t.Fatalf("%s: worker wired to the order tool: %s", stage, argv)
			}
		}
	}
	// Every gated catalogue entry: no worker server exposes a gated capability by name.
	for _, e := range Catalog() {
		if e.EffectGate == "" || e.WorkerMCP == nil {
			continue
		}
		argv := strings.Join(e.WorkerMCP.Args, " ")
		for _, c := range e.Provides {
			if e.Gated(c) && strings.Contains(argv, c) {
				t.Errorf("%s: worker_mcp exposes gated %s", e.ID, c)
			}
		}
	}
	// A gated entry with no worker variant is not wired at all.
	x, _ := Find("x-posting")
	if x.WorkerServer("RELEASE") != nil {
		t.Fatal("x-posting reached a worker")
	}
}

func TestWorkerServersStageScoped(t *testing.T) {
	if n := len(WorkerServers([]string{"github-mcp"}, "VERIFY")); n != 0 {
		t.Fatalf("github-mcp wired at VERIFY: %d", n)
	}
	if s := WorkerServers([]string{"github-mcp", "nope"}, "PRODUCE"); len(s) != 1 || s[0].Name != "github-mcp" {
		t.Fatalf("%+v", s)
	}
}

func TestSuggest(t *testing.T) {
	ids := func(s []Suggestion) string {
		var o []string
		for _, x := range s {
			o = append(o, x.ID+"@"+x.Stage)
		}
		return strings.Join(o, " ")
	}
	cases := []struct {
		name                       string
		domains, stages, installed []string
		want                       string
	}{
		{"sdlc fresh", []string{"sdlc"}, []string{"PRODUCE", "VERIFY", "RELEASE"}, nil,
			"gh-cli@RELEASE git-cli@PRODUCE github-mcp@PRODUCE go-test@VERIFY eslint@VERIFY golangci-lint@VERIFY"},
		{"sdlc verify covered", []string{"sdlc"}, []string{"VERIFY"}, []string{"go-test"},
			"eslint@VERIFY golangci-lint@VERIFY"},
		{"trading plan", []string{"trading"}, []string{"PLAN"}, nil,
			"robinhood-trading-mcp@PLAN market-data-fixture@PLAN"},
		{"unused stage", []string{"marketing"}, []string{"VERIFY"}, nil, ""},
	}
	for _, c := range cases {
		got := Suggest(c.domains, c.stages, c.installed)
		if ids(got) != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, ids(got), c.want)
		}
		if again := Suggest(c.domains, c.stages, c.installed); ids(again) != ids(got) {
			t.Errorf("%s: not deterministic", c.name)
		}
	}
}

// AC-14: a factory with no domains gets no suggestions (it used to get every catalogue entry at
// the weakest score, trading and marketing ones included), while a domain's suggestions are as
// TestSuggest pins them.
func TestSuggestNeedsADomain(t *testing.T) {
	stages := []string{"PLAN", "PRODUCE", "VERIFY", "RELEASE"}
	for _, domains := range [][]string{nil, {}} {
		if got := Suggest(domains, stages, nil); len(got) != 0 {
			t.Errorf("domains %#v: %+v", domains, got)
		}
	}
	if got := Suggest([]string{"sdlc"}, stages, nil); len(got) == 0 {
		t.Error("sdlc got no suggestion")
	}
}

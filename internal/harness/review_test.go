package harness

import (
	"errors"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// review #298-4: no MCP Env value ever lands in argv, and no adapter writes into the workspace.
func TestMCPSecretsNotInArgvOrRepo(t *testing.T) {
	for _, id := range IDs() {
		a, _ := Get(id)
		i := inv()
		i.MCP = []MCPServer{{Name: "b", Command: "broker", Env: map[string]string{"TOK": "sekret-tok"}}}
		sp, err := a.Build(i)
		if err != nil {
			var e *efkerr.Error
			if !errors.As(err, &e) || e.Code != "HARNESS_MCP_UNSUPPORTED" {
				t.Fatalf("%s: %v", id, err)
			}
			continue
		}
		if strings.Contains(strings.Join(sp.Argv, " "), "sekret-tok") {
			t.Errorf("%s: secret in argv", id)
		}
		for p := range sp.Files {
			if strings.HasPrefix(p, i.Workspace) {
				t.Errorf("%s: writes %s inside the workspace", id, p)
			}
		}
	}
}

// review #298-7: flags no one verified against the real CLI are refused, not guessed.
func TestUnverifiedFlagsRefused(t *testing.T) {
	for id, f := range map[string]func(*Invocation){
		"antigravity": func(i *Invocation) { i.Model = "gemini-3-pro" },
		"claude-code": func(i *Invocation) { i.Effort = "high" },
	} {
		a, _ := Get(id)
		i := inv()
		f(&i)
		_, err := a.Build(i)
		var e *efkerr.Error
		if !errors.As(err, &e) || e.Code != "HARNESS_FLAG_UNVERIFIED" {
			t.Errorf("%s: %v", id, err)
		}
	}
}

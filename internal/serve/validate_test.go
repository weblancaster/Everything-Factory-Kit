//go:build !windows

package serve

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const bin = "/opt/efk"

func s(v string) *string { return &v }

func TestValidateRejects(t *testing.T) {
	roots := []string{"/r"}
	sha := strings.Repeat("a", 64)
	rows := []RunRequest{
		{Argv: []string{"/tmp/efk", "overview"}, Cwd: "/r"},
		{Argv: []string{bin, "serve"}, Cwd: "/r"},
		{Argv: []string{bin, "reset"}, Cwd: "/r"},
		{Argv: []string{bin, "uninstall"}, Cwd: "/r"},
		{Argv: []string{bin, "init"}, Cwd: "/r"},
		{Argv: []string{bin, "daemon"}, Cwd: "/r"},
		{Argv: []string{bin, "factories", "forget", "x"}},
		{Argv: []string{bin, "factories", "--json"}, Cwd: "/r"},
		{Argv: []string{bin, "overview", "--json"}, Cwd: "/elsewhere"},
		{Argv: []string{bin, "pending", "--dir", "/tmp/x"}, Cwd: "/r"},
		{Argv: []string{bin, "pending", "--dir=/r/.factory"}, Cwd: "/r"},
		{Argv: []string{bin, "pending", "-dir", "/tmp"}, Cwd: "/r"},
		{Argv: []string{bin, "daemon", "install", "--efk-bin", "/tmp/efk", "--dir", "/r/.factory"}, Cwd: "/r"},
		{Argv: []string{bin, "config", "show", "--config", "x"}, Cwd: "/r"},
		{Argv: []string{bin, "approve", "effect:1", "--quote", "yes"}, Cwd: "/r"},
		{Argv: []string{bin, "ask", "--file", "-"}, Cwd: "/r", Stdin: s(strings.Repeat("a", 65537))},
		{Argv: []string{bin, "pending", "a\x00b"}, Cwd: "/r"},
		{Argv: []string{bin, "plan", "revise", "p", "--note", "--", "--dir", "/tmp/x"}, Cwd: "/r"},
		{Argv: []string{bin, "killswitch", "on", "--reason", "--", "--config", "/y"}, Cwd: "/r"},
		{Argv: []string{bin, "ask", "--file", "/etc/passwd"}, Cwd: "/r"},
		{Argv: []string{bin, "ask", "--file=-"}, Cwd: "/r", Stdin: s("x")},
		{Argv: []string{bin, "routine", "add", "/etc/passwd"}, Cwd: "/r"},
		{Argv: []string{bin, "routine", "edit", "r", "/tmp/x"}, Cwd: "/r"},
		{Argv: []string{bin, "config", "set", "--expect-sha", sha, "--dir", "/r/.factory", "--", "k"}, Cwd: "/r"},
		{Argv: []string{bin, "config", "set", "--expect-sha", sha, "--dir", "/r/.factory", "--", "k", "-v"}, Cwd: "/r"},
		{Argv: []string{bin, "config", "set", "--expect-sha", "--dir", "/r/.factory", "--", "k", "v"}, Cwd: "/r"},
		{Argv: []string{bin, "routine", "edit", "--json", "-", "/etc/passwd"}, Cwd: "/r"},
		{Argv: []string{bin, "factories", "reassign-port", "--json"}},
	}
	if len(rows) != 28 {
		t.Fatalf("rows = %d, want 28", len(rows))
	}
	for i, r := range rows {
		_, err := Validate(r, bin, roots)
		if err == nil {
			t.Errorf("row %d %q: accepted", i+1, r.Argv)
			continue
		}
		if got := codeOf(t, err); got != "REMOTE_ARGV_REJECTED" {
			t.Errorf("row %d: code %s", i+1, got)
		}
	}
}

func TestValidateAccepts(t *testing.T) {
	roots := []string{"/r"}
	sha := strings.Repeat("a", 64)
	dir := filepath.Join("/r", ".factory")
	rows := []struct {
		req  RunRequest
		want []string
	}{
		{RunRequest{Argv: []string{bin, "overview", "--json"}, Cwd: "/r"}, nil},
		{RunRequest{Argv: []string{bin, "plan", "approve", "p", "--confirm", "t", "--via", "app", "--dir", `/r\.factory`}, Cwd: "/r"},
			[]string{bin, "plan", "approve", "p", "--confirm", "t", "--via", "app", "--dir", dir}},
		{RunRequest{Argv: []string{bin, "config", "set", "--expect-sha", sha, "--dir", "/r/.factory", "--", "k", "v"}, Cwd: "/r"}, nil},
		{RunRequest{Argv: []string{bin, "daemon", "install", "--efk-bin", bin, "--dir", "/r/.factory"}, Cwd: "/r"}, nil},
		{RunRequest{Argv: []string{bin, "factories", "reassign-port", "efk-1"}}, nil},
		{RunRequest{Argv: []string{bin, "ask", "--file", "-", "--id", "x", "--dir", "/r/.factory"}, Cwd: "/r", Stdin: s("build X")}, nil},
		{RunRequest{Argv: []string{bin, "config", "set", "--expect-sha", sha, "--dry-run", "--dir", "/r/.factory", "--", "k", "v"}, Cwd: "/r"}, nil},
	}
	if len(rows) != 7 {
		t.Fatalf("rows = %d, want 7", len(rows))
	}
	for i, r := range rows {
		got, err := Validate(r.req, bin, roots)
		if err != nil {
			t.Errorf("row %d %q: %v", i+1, r.req.Argv, err)
			continue
		}
		want := r.want
		if want == nil {
			want = r.req.Argv
		}
		if !slices.Equal(got.Argv, want) {
			t.Errorf("row %d: argv %q, want %q", i+1, got.Argv, want)
		}
		if got.Cwd != r.req.Cwd || got.Stdin != r.req.Stdin {
			t.Errorf("row %d: cwd/stdin changed", i+1)
		}
	}
}

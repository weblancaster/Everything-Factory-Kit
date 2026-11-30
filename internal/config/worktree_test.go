package config

import (
	"fmt"
	"strings"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func TestWorktreeValidation(t *testing.T) {
	many := make([]string, MaxCopyIgnored+1)
	for i := range many {
		many[i] = fmt.Sprintf("d%d", i)
	}
	for _, tc := range []struct{ yaml, code, msg string }{
		{"worktree: {copy_ignored: [node_modules, .cache/go, config/local.env.d/x.txt], setup: make deps}\n", "", ""},
		{"worktree: {copy_ignored: [secrets], allow_secret_copies: [secrets/dev]}\n", "", ""},
		{"worktree: {}\n", "", ""},
		{"worktree: {copy_ignored: [/etc]}\n", "CONFIG_INVALID", "absolute"},
		{"worktree: {copy_ignored: [../x]}\n", "CONFIG_INVALID", ".."},
		{"worktree: {copy_ignored: [a/../../x]}\n", "CONFIG_INVALID", ".."},
		{"worktree: {copy_ignored: [\"*.log\"]}\n", "CONFIG_INVALID", "glob"},
		{"worktree: {copy_ignored: [\"a?\"]}\n", "CONFIG_INVALID", "glob"},
		{"worktree: {copy_ignored: [.git]}\n", "CONFIG_INVALID", ".git"},
		{"worktree: {copy_ignored: [a/.git/hooks]}\n", "CONFIG_INVALID", ".git"},
		{"worktree: {copy_ignored: [.factory]}\n", "CONFIG_INVALID", ".factory"},
		{"worktree: {copy_ignored: [.factory/cache]}\n", "CONFIG_INVALID", ".factory"},
		{"worktree: {copy_ignored: [./.factory/cache]}\n", "CONFIG_INVALID", ".factory"},
		{"worktree: {copy_ignored: [.worktrees]}\n", "CONFIG_INVALID", ".worktrees"},
		{"worktree: {copy_ignored: [.worktrees/t1/node_modules]}\n", "CONFIG_INVALID", ".worktrees"},
		{"worktree: {copy_ignored: [.]}\n", "CONFIG_INVALID", "repo root"},
		{"worktree: {copy_ignored: [\"\"]}\n", "CONFIG_INVALID", "copy_ignored"},
		{"worktree: {allow_secret_copies: [/abs]}\n", "CONFIG_INVALID", "absolute"},
		{"worktree: {copy_ignored: [" + strings.Join(many, ",") + "]}\n", "CONFIG_INVALID", "copy_ignored"},
		{"mode: folder\nworktree: {setup: make}\n", "CONFIG_INVALID", "folder factory"},
		{"mode: folder\nworktree: {copy_ignored: [a]}\n", "CONFIG_INVALID", "worktree"},
		{"mode: folder\nworktree: {}\n", "CONFIG_INVALID", "worktree"},
		{"mode: folder\n", "", ""},
	} {
		_, err := Parse("efk.yaml", []byte(tc.yaml), Options{})
		if tc.code == "" {
			if err != nil {
				t.Errorf("%q: %v", tc.yaml, err)
			}
			continue
		}
		e, ok := err.(*efkerr.Error)
		if !ok || e.Code != tc.code || !strings.Contains(e.Message, tc.msg) {
			t.Errorf("%.80q: got %v; want %s containing %q", tc.yaml, err, tc.code, tc.msg)
		}
	}
}

func TestMaxCopyIgnoredEntriesAccepted(t *testing.T) {
	ok := make([]string, MaxCopyIgnored)
	for i := range ok {
		ok[i] = fmt.Sprintf("d%d", i)
	}
	if _, err := Parse("efk.yaml", []byte("worktree: {copy_ignored: ["+strings.Join(ok, ",")+"]}\n"), Options{}); err != nil {
		t.Fatal(err)
	}
}

func TestWorktreeKeysAreSafety(t *testing.T) {
	for _, k := range []string{"worktree.copy_ignored", "worktree.allow_secret_copies", "worktree.setup"} {
		if got := Class(k, &Config{}); got != Safety {
			t.Errorf("%s: %s", k, got)
		}
	}
}

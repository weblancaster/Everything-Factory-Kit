package config

import (
	"fmt"
	"path"
	"strings"
)

// worktreeProblems validates worktree.copy_ignored entries the schema cannot express. Entries are
// slash-separated paths relative to the repo root.
func worktreeProblems(c *Config, line func(string) int) []Problem {
	var probs []Problem
	if n := len(c.Worktree.CopyIgnored); n > MaxCopyIgnored {
		probs = append(probs, Problem{"CONFIG_INVALID", line("/worktree/copy_ignored"), fmt.Sprintf("worktree.copy_ignored: %d entries, at most %d", n, MaxCopyIgnored)})
	}
	for i, e := range c.Worktree.CopyIgnored {
		if why := CopyIgnoredReason(e); why != "" {
			probs = append(probs, Problem{"CONFIG_INVALID", line(fmt.Sprintf("/worktree/copy_ignored/%d", i)), fmt.Sprintf("worktree.copy_ignored: %q %s", e, why)})
		}
	}
	for i, e := range c.Worktree.AllowSecretCopies {
		if why := CopyIgnoredReason(e); why != "" {
			probs = append(probs, Problem{"CONFIG_INVALID", line(fmt.Sprintf("/worktree/allow_secret_copies/%d", i)), fmt.Sprintf("worktree.allow_secret_copies: %q %s", e, why)})
		}
	}
	return probs
}

// CopyIgnoredReason says why e is not a legal worktree.copy_ignored entry ("" = legal).
func CopyIgnoredReason(e string) string {
	if e == "" {
		return "is empty"
	}
	if path.IsAbs(e) || strings.HasPrefix(e, `\`) || (len(e) > 1 && e[1] == ':') {
		return "is absolute; use a path relative to the repo root"
	}
	if strings.ContainsAny(e, "*?") {
		return "contains a glob (* or ?); list each path"
	}
	segs := strings.Split(strings.ReplaceAll(e, `\`, "/"), "/")
	for _, s := range segs {
		switch s {
		case "..":
			return "contains .."
		case ".git":
			return "has a .git segment"
		}
	}
	clean := path.Clean(strings.ReplaceAll(e, `\`, "/"))
	if clean == "." {
		return "is the repo root itself"
	}
	for _, r := range []string{".factory", ".worktrees"} {
		if clean == r || strings.HasPrefix(clean, r+"/") {
			return "is or lies under " + r
		}
	}
	return ""
}

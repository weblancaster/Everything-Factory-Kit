package config

import (
	"fmt"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

// folderProblems are the keys a folder factory cannot have: it has no git repo, so no `sdlc`
// block (repos, base branches, check fallbacks) and no git.* or gh.* effect, enabled or not.
// top (optional) finds an empty `sdlc: {}` the decoded struct cannot show.
func folderProblems(c *Config, top *yaml.Node, line func(string) int) []Problem {
	var probs []Problem
	if hasTopKey(top, "sdlc") || len(c.SDLC.Repos) > 0 || len(c.SDLC.BaseBranches) > 0 || len(c.SDLC.CheckFallbacks) > 0 {
		probs = append(probs, Problem{"CONFIG_INVALID", line("/sdlc"), "sdlc: a folder factory (mode: folder) has no git repo, branches or pull requests; remove the sdlc block"})
	}
	if hasTopKey(top, "worktree") || c.Worktree.Set() {
		probs = append(probs, Problem{"CONFIG_INVALID", line("/worktree"), "worktree: a folder factory (mode: folder) has no git worktrees; remove the worktree block"})
	}
	kinds := make([]string, 0, len(c.Effects))
	for k := range c.Effects {
		if strings.HasPrefix(k, "git.") || strings.HasPrefix(k, "gh.") {
			kinds = append(kinds, k)
		}
	}
	sort.Strings(kinds)
	for _, k := range kinds {
		probs = append(probs, Problem{"CONFIG_INVALID", line("/effects/" + k), fmt.Sprintf("effects.%s: a folder factory (mode: folder) runs no git or gh effects; remove it", k)})
	}
	return probs
}

// hasTopKey reports whether the top-level mapping top has key k (false when top is nil).
func hasTopKey(top *yaml.Node, k string) bool {
	if top == nil || top.Kind != yaml.MappingNode {
		return false
	}
	for i := 0; i+1 < len(top.Content); i += 2 {
		if top.Content[i].Value == k {
			return true
		}
	}
	return false
}

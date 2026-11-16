package cli

import "testing"

func TestStripGitignore(t *testing.T) {
	cases := []struct {
		in, want string
		changed  bool
	}{
		{"dist/\n# efk runtime state\n.factory/\n.worktrees/\nnode_modules/\n", "dist/\nnode_modules/\n", true},
		// The user's own .worktrees/ (above) stays; only the block's .factory/ goes. (This repo's real shape.)
		{"dist\n.worktrees/\n# efk runtime state\n.factory/\n", "dist\n.worktrees/\n", true},
		{".factory/\nbuild/\n", ".factory/\nbuild/\n", false}, // committed rule, no header: untouched
	}
	for _, c := range cases {
		got, changed := stripGitignore(c.in)
		if got != c.want || changed != c.changed {
			t.Errorf("stripGitignore(%q) = %q,%v; want %q,%v", c.in, got, changed, c.want, c.changed)
		}
	}
}

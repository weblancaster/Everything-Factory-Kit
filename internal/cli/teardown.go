package cli

import "strings"

// gitignoreHeader is the comment appendGitignore writes before GitignoreLines.
const gitignoreHeader = "# efk runtime state"

// stripGitignore removes the block appendGitignore wrote: the header line plus the
// GitignoreLines entries directly after it. Identical lines elsewhere are the user's and stay.
func stripGitignore(s string) (string, bool) {
	ours := map[string]bool{}
	for _, l := range GitignoreLines {
		ours[l] = true
	}
	lines := strings.Split(s, "\n")
	var keep []string
	changed := false
	for i := 0; i < len(lines); i++ {
		if strings.TrimSpace(lines[i]) != gitignoreHeader {
			keep = append(keep, lines[i])
			continue
		}
		changed = true
		for i+1 < len(lines) && ours[strings.TrimSpace(lines[i+1])] {
			i++
		}
	}
	return strings.Join(keep, "\n"), changed
}

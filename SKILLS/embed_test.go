package skills

import (
	"io/fs"
	"testing"
)

func TestEveryNameHasSkillMD(t *testing.T) {
	for _, n := range Names {
		if _, err := fs.Stat(FS, n+"/SKILL.md"); err != nil {
			t.Fatalf("%s: %v", n, err)
		}
	}
}

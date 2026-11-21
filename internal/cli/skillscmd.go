package cli

import (
	"flag"
	"io"
	"os"
	"os/exec"
	"path/filepath"

	shipped "github.com/weblancaster/Everything-Factory-Kit/SKILLS"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
	"github.com/weblancaster/Everything-Factory-Kit/internal/skills"
)

type skillHarness struct {
	ID        string `json:"id"`
	Dir       string `json:"dir"`
	Installed bool   `json:"installed"`
	// Missing names shipped skills absent from Dir when some are installed (an install that
	// predates a newly shipped skill); rerun `efk skills install` to complete it.
	Missing []string `json:"missing,omitempty"`
}

// Skills implements `efk skills list | install [--harness auto|ID,...]`: show or (re)install
// EFK's embedded agent skills in each harness's user skills directory.
func Skills(args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", "efk skills list | install [--harness auto|ID,...]")
	if len(args) == 0 {
		return usage
	}
	fs := flag.NewFlagSet("skills", flag.ContinueOnError)
	fs.SetOutput(errw)
	spec := fs.String("harness", "auto", "auto (detected plus installed harnesses) or a comma list of harness ids")
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	switch args[0] {
	case "list":
		hs := []skillHarness{}
		for _, id := range harness.IDs() {
			h := skillHarness{ID: id, Dir: skills.Dir(id, home, os.Getenv)}
			if h.Dir != "" {
				for _, n := range shipped.Names {
					if !dirExists(filepath.Join(h.Dir, n, "SKILL.md")) {
						h.Missing = append(h.Missing, n)
					}
				}
				h.Installed = len(h.Missing) == 0
				if len(h.Missing) == len(shipped.Names) {
					h.Missing = nil
				}
			}
			hs = append(hs, h)
		}
		return writeJSON(out, map[string]any{"skills": shipped.Names, "harnesses": hs})
	case "install":
		ids := skills.Targets(*spec, home, os.Getenv, exec.LookPath, dirExists)
		if len(ids) == 0 {
			return efkerr.New("SKILL_INSTALL_FAILED", "no agent harness detected; pass --harness <id>")
		}
		rs := skills.Install(ids, home, os.Getenv)
		if err := writeJSON(out, map[string]any{"skills": rs}); err != nil {
			return err
		}
		for _, r := range rs {
			if r.Error != "" {
				return efkerr.New("SKILL_INSTALL_FAILED", r.Harness+": "+r.Error)
			}
		}
		return nil
	}
	return usage
}

// Package skills installs EFK's embedded agent skills into a harness's user skills directory.
package skills

import (
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	shipped "github.com/weblancaster/Everything-Factory-Kit/SKILLS"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
)

// bins is the CLI each harness ships; used to find harnesses on PATH.
var bins = map[string]string{"claude-code": "claude", "codex": "codex", "pi": "pi", "hermes": "hermes", "antigravity": "agy"}

// Dir is the user skills directory for a harness, or "" when EFK does not know it.
func Dir(id, home string, getenv func(string) string) string {
	switch id {
	case "claude-code":
		return filepath.Join(home, ".claude", "skills")
	case "hermes":
		if h := strings.TrimSpace(getenv("HERMES_HOME")); h != "" {
			return filepath.Join(h, "skills")
		}
		return filepath.Join(home, ".hermes", "skills")
	case "codex":
		return filepath.Join(home, ".agents", "skills")
	case "pi":
		return filepath.Join(home, ".pi", "agent", "skills")
	}
	return ""
}

// Targets resolves --skills: "none" → nothing; "auto" → the detected harness plus every harness
// present on this machine (CLI on PATH or its home dir exists); otherwise a comma list of ids.
// Sorted, deduped. exists is os.Stat-based in production, faked in tests.
func Targets(spec, home string, getenv func(string) string, lookPath func(string) (string, error), exists func(string) bool) []string {
	set := map[string]bool{}
	switch spec {
	case "none":
	case "", "auto":
		if id, _ := harness.Detect(getenv); id != "" {
			set[id] = true
		}
		for id, b := range bins {
			if _, err := lookPath(b); err == nil {
				set[id] = true
			}
			for _, d := range homes(id, home, getenv) {
				if exists(d) {
					set[id] = true
				}
			}
		}
	default:
		for _, id := range strings.Split(spec, ",") {
			if id = strings.TrimSpace(id); id != "" {
				set[id] = true
			}
		}
	}
	out := make([]string, 0, len(set))
	for id := range set {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// homes are the dirs whose existence means the harness is installed for this user.
func homes(id, home string, getenv func(string) string) []string {
	switch id {
	case "claude-code":
		return []string{filepath.Join(home, ".claude")}
	case "hermes":
		if h := strings.TrimSpace(getenv("HERMES_HOME")); h != "" {
			return []string{h}
		}
		return []string{filepath.Join(home, ".hermes")}
	case "codex":
		return []string{filepath.Join(home, ".codex"), filepath.Join(home, ".agents")}
	case "pi":
		return []string{filepath.Join(home, ".pi")}
	}
	return nil
}

// Result is one skill install into one harness.
type Result struct {
	Harness string `json:"harness"`
	Skill   string `json:"skill"`
	Path    string `json:"path,omitempty"`
	Skipped string `json:"skipped,omitempty"`
	Error   string `json:"error,omitempty"`
}

// Install copies every shipped skill into each harness's skills dir, replacing older copies.
// A failure is reported per target, never fatal: the binary install must still succeed.
func Install(ids []string, home string, getenv func(string) string) []Result {
	var rs []Result
	for _, id := range ids {
		for _, name := range shipped.Names {
			r := Result{Harness: id, Skill: name}
			if _, err := harness.Get(id); err != nil {
				r.Error = err.Error()
			} else if dir := Dir(id, home, getenv); dir == "" {
				r.Skipped = "no known skills directory for " + id
			} else if err := installOne(name, filepath.Join(dir, name)); err != nil {
				r.Error = err.Error()
			} else {
				r.Path = filepath.Join(dir, name)
			}
			rs = append(rs, r)
		}
	}
	return rs
}

// marker identifies a dir EFK installed; a same-named dir without it belongs to the user.
const marker = ".efk-managed"

func installOne(name, dst string) error {
	sub, err := fs.Sub(shipped.FS, name)
	if err != nil {
		return err
	}
	if err := auditShipped(name, sub); err != nil {
		return err
	}
	if _, err := os.Stat(dst); err == nil {
		if _, err := os.Stat(filepath.Join(dst, marker)); err != nil {
			return efkerr.New("SKILL_INSTALL_FAILED", dst+" exists and was not installed by EFK; move it aside, then rerun efk skills install")
		}
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp, old := dst+".tmp", dst+".old"
	_ = os.RemoveAll(tmp)
	_ = os.RemoveAll(old)
	if err := os.CopyFS(tmp, sub); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(tmp, marker), []byte("installed by efk install-self; safe to delete the whole folder\n"), 0o644); err != nil {
		return err
	}
	// rename-aside: a copy always exists at dst or dst.old
	if _, err := os.Stat(dst); err == nil {
		if err := os.Rename(dst, old); err != nil {
			return err
		}
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Rename(old, dst)
		return err
	}
	return os.RemoveAll(old)
}

// auditShipped requires a shipped skill to pass with no warnings.
func auditShipped(name string, fsys fs.FS) error {
	a := kit.AuditSkill(fsys)
	if a.Pass && len(a.Warnings) == 0 {
		return nil
	}
	return efkerr.New("SKILL_AUDIT_FAILED", name+": "+strings.Join(append(append([]string(nil), a.Reasons...), a.Warnings...), "; "))
}

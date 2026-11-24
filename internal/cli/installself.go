package cli

import (
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/skills"
)

// InstallSelf implements `efk install-self [--to DIR] [--skills SPEC] [--json] [--restart-daemons]`:
// copy the running binary to DIR/efk (default ~/.local/bin) atomically, mode 0755, then install
// EFK's agent skills into the detected/present harnesses. Skill failures are reported, never change
// the exit code. With --restart-daemons every registered factory's installed daemon service is
// then restarted on DIR/efk (busy ones deferred), as the desktop app does after its startup sync;
// workers cannot (WORKER_FORBIDDEN, checked before anything is written).
func InstallSelf(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("install-self", flag.ContinueOnError)
	fs.SetOutput(errw)
	home, _ := os.UserHomeDir()
	to := fs.String("to", filepath.Join(home, ".local", "bin"), "install directory")
	_ = fs.Bool("json", false, "accepted for the desktop app; output is always JSON")
	skillsSpec := fs.String("skills", "auto", "agent skills: auto (detected harness plus installed harnesses) | none | comma list of harness ids")
	restart := fs.Bool("restart-daemons", false, "restart every registered factory's daemon service on the installed efk, deferring busy ones")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return efkerr.New("USAGE", "efk install-self [--to DIR] [--skills auto|none|ID,...] [--json] [--restart-daemons]")
	}
	if *restart && isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot restart daemon services")
	}
	report := upgradeCheck()
	if bad := report.blocking(); len(bad) > 0 {
		msg := "this efk cannot take over:"
		for _, f := range bad {
			msg += fmt.Sprintf(" %s (%s): %s;", f.ID, f.Path, f.Detail)
		}
		return efkerr.New("UPGRADE_BLOCKED", msg)
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	if self, err = filepath.EvalSymlinks(self); err != nil {
		return err
	}
	src, err := os.ReadFile(self)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(*to, 0o755); err != nil {
		return err
	}
	dst := filepath.Join(*to, "efk")
	replaced := ""
	if st, err := os.Lstat(dst); err == nil {
		if st.Mode()&os.ModeSymlink != 0 {
			target, _ := os.Readlink(dst)
			replaced = "symlink to " + target
		} else {
			replaced = "file " + dst
		}
	}
	tmp := dst + ".tmp"
	if err := os.WriteFile(tmp, src, 0o755); err != nil {
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		return err
	}
	onPath := false
	for _, d := range filepath.SplitList(os.Getenv("PATH")) {
		if filepath.Clean(d) == filepath.Clean(*to) {
			onPath = true
		}
	}
	res := map[string]any{"installed": dst, "on_path": onPath}
	var warnings []string
	if report.RegistryError != nil {
		warnings = append(warnings, "factory registry unreadable, factories not checked: "+report.RegistryError.Message)
	}
	for _, f := range report.Factories {
		if f.Verdict == "missing" {
			warnings = append(warnings, "factory "+f.ID+" path is missing: "+f.Path)
		}
	}
	if len(warnings) > 0 {
		res["warnings"] = warnings
	}
	if replaced != "" {
		res["replaced"] = replaced // e.g. an old TypeScript-era `dist/cli.js` link
	}
	if ids := skills.Targets(*skillsSpec, home, os.Getenv, exec.LookPath, dirExists); len(ids) > 0 {
		res["skills"] = skills.Install(ids, home, os.Getenv)
	} else {
		res["skills"] = []skills.Result{}
		res["skills_hint"] = "no agent harness detected; run efk skills install --harness <id>"
	}
	if *restart { // only now: DIR/efk is written
		bin, err := filepath.Abs(dst)
		if err != nil {
			return err
		}
		res["daemons"] = restartDaemons(bin)
	}
	return writeJSON(out, res)
}

func dirExists(d string) bool { _, err := os.Stat(d); return err == nil }

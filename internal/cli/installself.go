package cli

import (
	"flag"
	"io"
	"os"
	"path/filepath"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

// InstallSelf implements `efk install-self [--to DIR]`: copy the running binary to DIR/efk
// (default ~/.local/bin) atomically, mode 0755.
func InstallSelf(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("install-self", flag.ContinueOnError)
	fs.SetOutput(errw)
	home, _ := os.UserHomeDir()
	to := fs.String("to", filepath.Join(home, ".local", "bin"), "install directory")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return efkerr.New("USAGE", "efk install-self [--to DIR]")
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
	if replaced != "" {
		res["replaced"] = replaced // e.g. an old TypeScript-era `dist/cli.js` link
	}
	return writeJSON(out, res)
}

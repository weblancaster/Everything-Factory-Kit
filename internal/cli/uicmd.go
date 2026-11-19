package cli

import (
	"io"
	"os"
	"path/filepath"
	"runtime"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/uibundle"
)

const uiAppName = "io.everythingfactory.efk"

// uiRoot is where the native shell looks for installed UI bundles.
func uiRoot(getenv func(string) string) string {
	if d := getenv("EFK_UI_DIR"); d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	if runtime.GOOS == "darwin" {
		return filepath.Join(home, "Library", "Application Support", uiAppName, "ui")
	}
	if x := getenv("XDG_DATA_HOME"); x != "" {
		return filepath.Join(x, uiAppName, "ui")
	}
	return filepath.Join(home, ".local", "share", uiAppName, "ui")
}

// UI implements `efk ui install <bundle.tar> [--json]`: verify a locally built UI bundle and
// install it where the desktop shell picks it up. No network, no download.
func UI(args []string, out, errw io.Writer) error {
	var rest []string
	for _, a := range args {
		if a != "--json" {
			rest = append(rest, a)
		}
	}
	if len(rest) != 2 || rest[0] != "install" {
		return efkerr.New("USAGE", "efk ui install <dist/ui-VERSION.tar> [--json]")
	}
	m, dst, err := uibundle.Install(rest[1], uiRoot(os.Getenv))
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"installed": dst, "version": m.Version, "min_shell": m.MinShell, "keep": uibundle.Keep})
}

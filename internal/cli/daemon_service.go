package cli

import (
	"bytes"
	"encoding/xml"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"text/template"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

// serviceRunner runs launchctl/systemctl; tests swap it (never touch the real service manager).
var serviceRunner = func(name string, args ...string) error {
	b, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %v: %s", name, strings.Join(args, " "), err, bytes.TrimSpace(b))
	}
	return nil
}

var serviceOS = runtime.GOOS

const launchdPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{{.Label}}</string>
  <key>ProgramArguments</key><array><string>{{.Bin}}</string><string>daemon</string><string>--dir</string><string>{{.Dir}}</string></array>
  <key>WorkingDirectory</key><string>{{.Root}}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>{{.Path}}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>{{.Log}}</string>
  <key>StandardErrorPath</key><string>{{.Log}}</string>
</dict></plist>
`

const systemdUnit = `[Unit]
Description=EFK factory daemon ({{.Root}})

[Service]
WorkingDirectory={{.Root}}
Environment=PATH={{.Path}}
ExecStart="{{.Bin}}" daemon --dir {{.Dir}}
Restart=on-failure
StandardOutput=append:{{.Log}}
StandardError=append:{{.Log}}

[Install]
WantedBy=default.target
`

type serviceSpec struct{ Label, Bin, Dir, Root, Path, Log, File string }

// daemonService implements `efk daemon install|uninstall|status`: a per-user launchd agent
// (macOS) or systemd --user unit (Linux) running `efk daemon` in this repo, as the current user
// (so it uses the same ambient gh/git login).
func daemonService(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("daemon "+args[0], flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	efkBin := ""
	if args[0] == "install" {
		fs.StringVar(&efkBin, "efk-bin", "", "absolute path of the efk binary the service runs (default: this binary)")
	}
	usage := efkerr.New("USAGE", "efk daemon install [--efk-bin PATH] | uninstall | status [--dir D]")
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() > 0 {
		return usage
	}
	if efkBin != "" {
		if st, err := os.Stat(efkBin); !filepath.IsAbs(efkBin) || err != nil || st.IsDir() || st.Mode().Perm()&0o111 == 0 {
			return usage
		}
	}
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot manage the daemon service")
	}
	sp, err := serviceFor(*dir, repoRoot(*dir))
	if err != nil {
		return err
	}
	switch args[0] {
	case "status":
		_, err := os.Stat(sp.File)
		running := lock.Held(filepath.Join(sp.Dir, "locks", "daemon.lock"))
		return writeJSON(out, map[string]any{"installed": err == nil, "file": sp.File, "label": sp.Label,
			"running": running, "service": map[string]any{"installed": err == nil}})
	case "uninstall":
		if err := stopService(sp); err != nil {
			return err
		}
		return writeJSON(out, map[string]any{"uninstalled": sp.File})
	}
	if _, err := os.Stat(filepath.Join(sp.Dir, "efk.yaml")); err != nil {
		return efkerr.New("CONFIG_NOT_FOUND", "no "+filepath.Join(sp.Dir, "efk.yaml")+"; run `efk init` first")
	}
	if efkBin != "" {
		sp.Bin = efkBin
	}
	tmpl := systemdUnit
	if serviceOS == "darwin" {
		tmpl = launchdPlist
	}
	data := sp
	if serviceOS == "darwin" { // plist is XML: escape the values, never the template
		for _, f := range []*string{&data.Label, &data.Bin, &data.Dir, &data.Root, &data.Path, &data.Log} {
			var e bytes.Buffer
			_ = xml.EscapeText(&e, []byte(*f))
			*f = e.String()
		}
	}
	var buf bytes.Buffer
	if err := template.Must(template.New("svc").Parse(tmpl)).Execute(&buf, data); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(sp.File), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(sp.File, buf.Bytes(), 0o644); err != nil {
		return err
	}
	if serviceOS == "darwin" {
		_ = serviceRunner("launchctl", "unload", sp.File)
		err = serviceRunner("launchctl", "load", "-w", sp.File)
	} else {
		if err = serviceRunner("systemctl", "--user", "daemon-reload"); err == nil {
			err = serviceRunner("systemctl", "--user", "enable", "--now", sp.Label+".service")
		}
	}
	if err != nil {
		return efkerr.New("SERVICE_FAILED", err.Error())
	}
	// Register only after the service loaded, so a failure leaves no ghost entry.
	if _, err := registry.Upsert(sp.Root); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"installed": sp.File, "label": sp.Label, "log": sp.Log})
}

// repoRoot is the repo a factory dir belongs to: its parent (<repo>/.factory), never the process
// cwd, so `efk daemon status --dir X` from anywhere inspects X's service.
func repoRoot(dir string) string {
	d, err := filepath.Abs(filepath.Clean(dir))
	if err != nil {
		return filepath.Dir(filepath.Clean(dir))
	}
	return filepath.Dir(d)
}

func serviceFor(dir, root string) (serviceSpec, error) {
	var sp serviceSpec
	if serviceOS != "darwin" && serviceOS != "linux" {
		return sp, efkerr.New("SERVICE_UNSUPPORTED", "daemon install supports macOS (launchd) and Linux (systemd --user); run `efk daemon` yourself")
	}
	var err error
	if root, err = filepath.Abs(root); err != nil {
		return sp, err
	}
	if sp.Dir, err = filepath.Abs(dir); err != nil {
		return sp, err
	}
	if sp.Bin, err = os.Executable(); err != nil {
		return sp, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return sp, err
	}
	sp.Root, sp.Path, sp.Log = root, os.Getenv("PATH"), filepath.Join(sp.Dir, "daemon.log")
	sp.Label = "dev.efk.daemon." + plan.Slug(filepath.Base(root))
	if serviceOS == "darwin" {
		sp.File = filepath.Join(home, "Library", "LaunchAgents", sp.Label+".plist")
	} else {
		sp.File = filepath.Join(home, ".config", "systemd", "user", sp.Label+".service")
	}
	return sp, nil
}

// stopService unloads/disables the per-user service and removes its file. Missing file is fine.
func stopService(sp serviceSpec) error {
	if serviceOS == "darwin" {
		_ = serviceRunner("launchctl", "unload", sp.File)
	} else {
		_ = serviceRunner("systemctl", "--user", "disable", "--now", sp.Label+".service")
	}
	if err := os.Remove(sp.File); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

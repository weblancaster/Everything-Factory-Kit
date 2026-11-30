package cli

import (
	"bytes"
	"context"
	"encoding/xml"
	"flag"
	"fmt"
	"html"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"text/template"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/plan"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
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
{{- if .MemoryMaxBytes}}
MemoryMax={{.MemoryMaxBytes}}
{{- end}}
{{- if .TasksMax}}
TasksMax={{.TasksMax}}
{{- end}}

[Install]
WantedBy=default.target
`

type serviceSpec struct {
	Label, Bin, Dir, Root, Path, Log, File string
	// MemoryMaxBytes and TasksMax are limits.daemon_memory_max / limits.daemon_tasks_max; 0 = unset.
	// Only the systemd unit renders them (the launchd plist is unchanged).
	MemoryMaxBytes int64
	TasksMax       int
	// limitsErr is why those limits could not be read from a present but invalid config. status and
	// uninstall ignore it; writeService refuses to render a unit that would silently drop a cap.
	limitsErr error
	// Legacy lists older service files for this same factory (pre per-factory naming):
	// Bun-era io.everythingfactory.<id> and folder-only dev.efk.daemon.<slug>.
	Legacy []legacyService `json:"-"`
}

type legacyService struct {
	Label string `json:"label"`
	File  string `json:"file"`
}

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
		res := map[string]any{"installed": err == nil, "file": sp.File, "label": sp.Label,
			"running": running, "service": map[string]any{"installed": err == nil}, "legacy": sp.Legacy,
			"in_flight": 0}
		if b, berr := store.Open(sp.Dir, store.Options{}).Board(context.Background()); berr == nil {
			res["in_flight"] = claimedTasks(b)
		}
		if at, interval, ok := readDaemonTick(sp.Dir); ok { // omitted when the daemon never ticked
			res["last_tick_at"] = at.UTC().Format(time.RFC3339)
			res["interval_sec"] = interval
		}
		if sp.installedFile() != "" {
			e := efkBinFor(sp.Dir)
			res["efk_bin"] = map[string]any{"path": e.Path, "build": e.Build, "this_efk": e.ThisEfk,
				"this_build": e.ThisBuild, "differs": e.Differs, "fix": e.Fix}
		}
		return writeJSON(out, res)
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
	if err := writeService(sp); err != nil {
		return err
	}
	if err := loadService(sp, false); err != nil {
		return efkerr.New("SERVICE_FAILED", err.Error())
	}
	// Migrate only once the new service loaded (a failed load keeps the old one).
	if err := migrateLegacy(sp); err != nil {
		return err
	}
	// Register only after the service loaded, so a failure leaves no ghost entry.
	if _, err := registry.Upsert(sp.Root); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"installed": sp.File, "label": sp.Label, "log": sp.Log, "migrated": sp.Legacy})
}

// writeService renders sp's launchd plist or systemd unit and writes it to sp.File.
func writeService(sp serviceSpec) error {
	if sp.limitsErr != nil {
		return sp.limitsErr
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
	return os.WriteFile(sp.File, buf.Bytes(), 0o644)
}

// loadService loads the file writeService wrote into the service manager. `systemctl enable --now`
// leaves an already running unit on its old process, so a rewritten unit that must exec its new
// binary (restart) uses `enable` + `restart`; launchd's unload + load -w restarts either way.
func loadService(sp serviceSpec, restart bool) error {
	if serviceOS == "darwin" {
		_ = serviceRunner("launchctl", "unload", sp.File)
		return serviceRunner("launchctl", "load", "-w", sp.File)
	}
	if err := serviceRunner("systemctl", "--user", "daemon-reload"); err != nil {
		return err
	}
	unit := sp.Label + ".service"
	if !restart {
		return serviceRunner("systemctl", "--user", "enable", "--now", unit)
	}
	if err := serviceRunner("systemctl", "--user", "enable", unit); err != nil {
		return err
	}
	return serviceRunner("systemctl", "--user", "restart", unit)
}

// migrateLegacy stops and removes the older services of this factory; the new daemon takes the
// lock once they exit. Call it only after the new service loaded.
func migrateLegacy(sp serviceSpec) error {
	for _, l := range sp.Legacy {
		if err := stopUnit(l.Label, l.File); err != nil {
			return efkerr.New("SERVICE_FAILED", "remove legacy service "+l.File+": "+err.Error())
		}
	}
	return nil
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
	// The label carries the registry id's hash so same-named folders get distinct services.
	real := root
	if r, err := filepath.EvalSymlinks(root); err == nil {
		real = r
	}
	id := registry.IDFor(real)
	slug := "dev.efk.daemon." + plan.Slug(filepath.Base(root))
	sp.Label = slug + "-" + strings.TrimPrefix(id, "efk-")
	svcDir, ext := filepath.Join(home, ".config", "systemd", "user"), ".service"
	if serviceOS == "darwin" {
		svcDir, ext = filepath.Join(home, "Library", "LaunchAgents"), ".plist"
	}
	sp.File = filepath.Join(svcDir, sp.Label+ext)
	if serviceOS == "linux" { // launchd has no equivalent: the plist path never reads the limits
		sp.MemoryMaxBytes, sp.TasksMax, sp.limitsErr = daemonLimits(sp.Dir)
	}
	sp.Legacy = []legacyService{}
	if f := filepath.Join(svcDir, "io.everythingfactory."+id+ext); fileExists(f) {
		sp.Legacy = append(sp.Legacy, legacyService{"io.everythingfactory." + id, f})
	}
	// The folder-only name may belong to another same-named repo: claim it only if it runs this dir.
	if f := filepath.Join(svcDir, slug+ext); fileExists(f) && legacyOwns(f, sp.Dir) {
		sp.Legacy = append(sp.Legacy, legacyService{slug, f})
	}
	return sp, nil
}

// daemonLimits reads limits.daemon_memory_max and limits.daemon_tasks_max from the effective config
// of the factory dir (both operational: the file wins). A missing efk.yaml means no limits; an
// unreadable or invalid one returns the error for writeService to surface.
func daemonLimits(dir string) (int64, int, error) {
	path := filepath.Join(dir, "efk.yaml")
	if !fileExists(path) {
		return 0, 0, nil
	}
	file, err := config.Load(path, config.Options{})
	if err != nil {
		return 0, 0, err
	}
	eff, _, err := config.Effective(file, nil, nil)
	if err != nil {
		return 0, 0, err
	}
	var mem int64
	if eff.Limits.DaemonMemoryMax != "" {
		if mem, err = config.ParseSize(eff.Limits.DaemonMemoryMax); err != nil {
			return 0, 0, efkerr.New("CONFIG_INVALID", "limits.daemon_memory_max: "+err.Error())
		}
	}
	return mem, eff.Limits.DaemonTasksMax, nil
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

// legacyOwns reports whether a service file runs `efk daemon --dir <this factory dir>`: the exact
// --dir value (plist <string> or systemd ExecStart arg) compared after unescaping and resolving
// symlinks, so /x/api never claims /x/api-old's service.
func legacyOwns(file, dir string) bool {
	b, err := os.ReadFile(file)
	if err != nil {
		return false
	}
	m := legacyDirRe.FindSubmatch(b)
	if m == nil {
		return false
	}
	got := string(m[1])
	if got == "" {
		got = string(m[2])
	}
	return canonical(html.UnescapeString(got)) == canonical(dir)
}

var legacyDirRe = regexp.MustCompile(`<string>--dir</string>\s*<string>([^<]*)</string>|daemon --dir (\S+)`)

func canonical(p string) string {
	if a, err := filepath.Abs(p); err == nil {
		p = a
	}
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r
	}
	return p
}

// stopService unloads/disables the per-user service and removes its file. Missing file is fine.
// Legacy services for the same factory are removed too.
func stopService(sp serviceSpec) error {
	for _, l := range sp.Legacy {
		if err := stopUnit(l.Label, l.File); err != nil {
			return err
		}
	}
	err := stopUnit(sp.Label, sp.File)
	if serviceOS == "linux" {
		// Per-run scopes live in the factory slice, not in the daemon's service: stopping the
		// service alone would leave them running.
		_ = serviceRunner("systemctl", "--user", "stop", sliceFor(sp.Label))
	}
	return err
}

func stopUnit(label, file string) error {
	if serviceOS == "darwin" {
		_ = serviceRunner("launchctl", "unload", file)
	} else {
		_ = serviceRunner("systemctl", "--user", "disable", "--now", label+".service")
	}
	if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// installedFile is the first present service file for this factory (current, else legacy), or "".
func (sp serviceSpec) installedFile() string {
	if fileExists(sp.File) {
		return sp.File
	}
	if len(sp.Legacy) > 0 {
		return sp.Legacy[0].File
	}
	return ""
}

// daemonTickFile is the daemon heartbeat: its mtime is the last loop, its body the interval in seconds.
func daemonTickFile(dir string) string {
	return filepath.Join(filepath.Clean(dir), "locks", "daemon.tick")
}

// touchDaemonTick records one daemon loop. `efk daemon status` reports it as last_tick_at so the
// app can tell a hung daemon (work in flight, stale tick) from a busy one.
func touchDaemonTick(dir string, interval time.Duration) error {
	return os.WriteFile(daemonTickFile(dir), []byte(strconv.Itoa(int(interval/time.Second))), 0o644)
}

func readDaemonTick(dir string) (time.Time, int, bool) {
	st, err := os.Stat(daemonTickFile(dir))
	if err != nil {
		return time.Time{}, 0, false
	}
	body, _ := os.ReadFile(daemonTickFile(dir))
	n, err := strconv.Atoi(strings.TrimSpace(string(body)))
	if err != nil || n < 1 {
		n = 30
	}
	return st.ModTime(), n, true
}

// claimedTasks counts task runs in progress (board status claimed). It includes runs the daemon
// executes synchronously, which its in-process busy map does not track.
func claimedTasks(b board.Board) int {
	n := 0
	for _, t := range b.Tasks {
		if t.Status == board.StatusClaimed {
			n++
		}
	}
	return n
}

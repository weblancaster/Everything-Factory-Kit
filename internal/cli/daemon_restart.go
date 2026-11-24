package cli

import (
	"context"
	"errors"
	"html"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/lock"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// daemonRestarts is the `daemons` object of `install-self --restart-daemons`: registry ids by
// outcome, and `<id>: <message>` for each factory whose restart failed.
type daemonRestarts struct {
	Restarted []string `json:"restarted"`
	Deferred  []string `json:"deferred"`
	Skipped   []string `json:"skipped"`
	Warnings  []string `json:"warnings"`
}

// restartDaemons moves the installed daemon service of every registered factory onto bin (the
// absolute path of the efk install-self just wrote), as the desktop app does after its startup
// sync. A factory that fails adds a warning and the loop goes on.
func restartDaemons(bin string) daemonRestarts {
	res := daemonRestarts{Restarted: []string{}, Deferred: []string{}, Skipped: []string{}, Warnings: []string{}}
	reg, err := registry.Read()
	if err != nil {
		res.Warnings = append(res.Warnings, "factory registry unreadable, no daemon restarted: "+errMessage(err))
		return res
	}
	for _, e := range reg.Factories {
		outcome, err := restartDaemon(e, bin)
		switch {
		case err != nil:
			res.Warnings = append(res.Warnings, e.ID+": "+errMessage(err))
		case outcome == "restarted":
			res.Restarted = append(res.Restarted, e.ID)
		case outcome == "deferred":
			res.Deferred = append(res.Deferred, e.ID)
		default:
			res.Skipped = append(res.Skipped, e.ID)
		}
	}
	return res
}

// restartDaemon returns "skipped" (root gone, or no installed service), "deferred" (busy: the
// service is left untouched) or "restarted". The rewritten unit runs bin and keeps the PATH of
// the installed service file, with bin's directory first.
func restartDaemon(e registry.Entry, bin string) (string, error) {
	if _, err := os.Stat(e.Root); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "skipped", nil
		}
		return "", err
	}
	sp, err := serviceFor(filepath.Join(e.Root, ".factory"), e.Root)
	if err != nil {
		return "", err
	}
	file := sp.installedFile()
	if file == "" {
		return "skipped", nil
	}
	if !readDaemonState(sp.Dir).canRestart(time.Now()) {
		return "deferred", nil
	}
	path := servicePath(file)
	if path == "" {
		path = sp.Path // this process's PATH
	}
	sp.Bin, sp.Path = bin, pathWithDir(path, filepath.Dir(bin))
	if err := writeService(sp); err != nil {
		return "", err
	}
	if err := loadService(sp, true); err != nil {
		return "", efkerr.New("SERVICE_FAILED", err.Error())
	}
	if err := migrateLegacy(sp); err != nil {
		return "", err
	}
	if _, err := registry.Upsert(sp.Root); err != nil {
		return "", err
	}
	return "restarted", nil
}

// daemonState is what `efk daemon status` reads about a factory's daemon.
type daemonState struct {
	running  bool
	inFlight int           // board tasks in claimed
	tick     time.Time     // last heartbeat; zero when the daemon never ticked
	interval time.Duration // the daemon's tick interval
}

// readDaemonState reads dir (a factory's .factory) the way `efk daemon status` does. It never
// writes, takes no lock and creates no file.
func readDaemonState(dir string) daemonState {
	s := daemonState{running: lock.Held(filepath.Join(dir, "locks", "daemon.lock"))}
	if b, err := store.Open(dir, store.Options{}).Board(context.Background()); err == nil {
		s.inFlight = claimedTasks(b)
	}
	if at, interval, ok := readDaemonTick(dir); ok {
		s.tick, s.interval = at, time.Duration(interval)*time.Second
	}
	return s
}

// canRestart is can_restart in desktop/src-tauri/src/update.rs: a stopped or idle daemon may be
// restarted, and so may a hung one (work in flight, last tick older than 3 intervals). A running
// daemon with work in flight and a fresh or missing tick is busy: it is never interrupted.
func (s daemonState) canRestart(now time.Time) bool {
	hung := !s.tick.IsZero() && now.Sub(s.tick) > 3*s.interval
	return !s.running || s.inFlight == 0 || hung
}

var (
	systemdPathRe = regexp.MustCompile(`(?m)^[ \t]*Environment=PATH=(.*)$`)
	launchdPathRe = regexp.MustCompile(`<key>PATH</key>\s*<string>([^<]*)</string>`)
)

// servicePath is the PATH the service file gives its daemon (systemd `Environment=PATH=`, launchd
// EnvironmentVariables PATH, XML-unescaped), or "" when the file has none or cannot be read.
func servicePath(file string) string {
	b, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	if serviceOS == "darwin" {
		if m := launchdPathRe.FindSubmatch(b); m != nil {
			return strings.TrimSpace(html.UnescapeString(string(m[1])))
		}
		return ""
	}
	if m := systemdPathRe.FindSubmatch(b); m != nil {
		return strings.TrimSpace(string(m[1]))
	}
	return ""
}

// pathWithDir is path with dir prepended, unless dir is already one of its entries.
func pathWithDir(path, dir string) string {
	for _, d := range filepath.SplitList(path) {
		if filepath.Clean(d) == filepath.Clean(dir) {
			return path
		}
	}
	if path == "" {
		return dir
	}
	return dir + string(filepath.ListSeparator) + path
}

// errMessage is the message of an efkerr error, without its code; other errors print as is.
func errMessage(err error) string {
	var ee *efkerr.Error
	if errors.As(err, &ee) {
		return ee.Message
	}
	return err.Error()
}

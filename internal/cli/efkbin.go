package cli

import (
	"crypto/sha256"
	"debug/buildinfo"
	"encoding/hex"
	"html"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Seams tests swap: the path of this efk and the build reader.
var (
	efkThisPath = func() string {
		p, err := os.Executable()
		if err != nil {
			return ""
		}
		if r, err := filepath.EvalSymlinks(p); err == nil {
			return r
		}
		return p
	}
	efkReadBuild = buildinfo.ReadFile
)

// efkBin is what efkBinFor reports about a factory's installed daemon service.
type efkBin struct {
	Installed bool   `json:"-"`    // a service file (current or legacy) exists
	Path      string `json:"path"` // the daemon's efk; "" when unknown
	Build     string `json:"build"`
	ThisEfk   string `json:"this_efk"`
	ThisBuild string `json:"this_build"`
	Differs   bool   `json:"differs"`
	Fix       string `json:"fix"` // a printed command; "" when Differs is false
	Older     bool   `json:"-"`   // Fix is the older-CLI command: the daemon's efk is the newer build
}

var (
	systemdExecRe = regexp.MustCompile(`(?m)^[ \t]*ExecStart=[ \t]*(?:"([^"\n]*)"|(\S+))`)
	launchdExecRe = regexp.MustCompile(`<key>ProgramArguments</key>\s*<array>\s*<string>([^<]*)</string>`)
	shellPlainRe  = regexp.MustCompile(`^[A-Za-z0-9_@%+=:,./-]+$`)
)

// efkBinFor reads the factory dir's installed service file and compares the efk it runs with this
// efk. It is read-only: it writes nothing under dir.
func efkBinFor(dir string) efkBin {
	r := efkBin{ThisEfk: efkThisPath()}
	sp, err := serviceFor(dir, repoRoot(dir))
	if err != nil {
		return r
	}
	file := sp.installedFile()
	if file == "" {
		return r
	}
	r.Installed = true
	r.Path = serviceEfk(file)

	thisB, daemonB := readEfkBuild(r.ThisEfk), efkBuild{label: "missing"}
	if r.Path != "" {
		daemonB = readEfkBuild(r.Path)
	}
	r.ThisBuild, r.Build = thisB.label, daemonB.label

	switch {
	case r.Path == "":
		r.Differs = true
	case thisB.rev != "" && daemonB.rev != "":
		r.Differs = thisB.rev != daemonB.rev
	default:
		a, b := fileSum(r.ThisEfk), fileSum(r.Path)
		r.Differs = a == "" || b == "" || a != b
	}
	if !r.Differs {
		return r
	}
	if !thisB.at.IsZero() && !daemonB.at.IsZero() && daemonB.at.After(thisB.at) {
		r.Older = true
		r.Fix = shellWords(r.Path, "install-self")
		return r
	}
	home, _ := os.UserHomeDir()
	bin := "~/.efk/bin"
	if home != "" {
		bin = filepath.Join(home, ".efk", "bin")
	}
	r.Fix = shellWords(r.ThisEfk, "install-self", "--to", bin, "--restart-daemons")
	return r
}

// serviceEfk is the program a service file runs: the first word of the systemd ExecStart value
// (double quotes optional) or the first <string> of the launchd ProgramArguments, XML-unescaped.
// "" when the file has neither, cannot be read, or the program's base name is not `efk`.
func serviceEfk(file string) string {
	b, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	var p string
	if serviceOS == "darwin" {
		if m := launchdExecRe.FindSubmatch(b); m != nil {
			p = strings.TrimSpace(html.UnescapeString(string(m[1])))
		}
	} else if m := systemdExecRe.FindSubmatch(b); m != nil {
		p = string(m[1])
		if p == "" {
			p = string(m[2])
		}
	}
	if p == "" || filepath.Base(p) != "efk" {
		return ""
	}
	return p
}

type efkBuild struct {
	label string
	rev   string    // vcs.revision, "" when absent
	at    time.Time // vcs.time when it parses as RFC 3339
}

// readEfkBuild labels path: `<rev7>[-dirty][ <vcs.time>]`, `sha256:<12 hex>` for a readable file
// without vcs.revision, `missing` when it cannot be read. Malformed metadata never panics.
func readEfkBuild(path string) efkBuild {
	if bi, err := efkReadBuild(path); err == nil && bi != nil {
		set := map[string]string{}
		for _, s := range bi.Settings {
			set[s.Key] = s.Value
		}
		if rev := set["vcs.revision"]; rev != "" {
			b := efkBuild{rev: rev, label: rev}
			if len(rev) > 7 {
				b.label = rev[:7]
			}
			if set["vcs.modified"] == "true" {
				b.label += "-dirty"
			}
			if t := set["vcs.time"]; t != "" {
				b.label += " " + t
				if at, err := time.Parse(time.RFC3339, t); err == nil {
					b.at = at
				}
			}
			return b
		}
	}
	sum := fileSum(path)
	if sum == "" {
		return efkBuild{label: "missing"}
	}
	return efkBuild{label: "sha256:" + sum[:12]}
}

// fileSum is the hex sha256 of path, "" when it cannot be read.
func fileSum(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

// shellWords is a command that pastes into a POSIX shell unchanged: a word matching
// ^[A-Za-z0-9_@%+=:,./-]+$ is written as is, any other in single quotes with ' as '\”.
func shellWords(words ...string) string {
	out := make([]string, len(words))
	for i, w := range words {
		if shellPlainRe.MatchString(w) {
			out[i] = w
		} else {
			out[i] = "'" + strings.ReplaceAll(w, "'", `'\''`) + "'"
		}
	}
	return strings.Join(out, " ")
}

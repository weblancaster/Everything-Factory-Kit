// Package uibundle installs a locally built desktop UI bundle (dist/ui-<ver>.tar) into the
// app-support ui/<version>/ directory the native shell loads from.
package uibundle

import (
	"archive/tar"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

const ManifestName = "ui-manifest.json"

// Keep is how many installed bundle versions survive an install.
const Keep = 3

// Manifest is ui-manifest.json. SHA256 is TreeHash over every file except the manifest.
type Manifest struct {
	Version  string `json:"version"`
	MinShell string `json:"min_shell"`
	SHA256   string `json:"sha256"`
}

const num = `(0|[1-9][0-9]*)`

var (
	shellRe   = regexp.MustCompile(`^` + num + `\.` + num + `\.` + num + `$`)
	versionRe = regexp.MustCompile(`^` + num + `\.` + num + `\.` + num + `-ui\.([0-9]{14})$`)
)

// StateDir is the sibling ui-state/ directory of the bundle root (ui/).
func StateDir(root string) string { return filepath.Join(filepath.Dir(root), "ui-state") }

// key is a parsed version: MAJOR, MINOR, PATCH, then the 14-digit timestamp (0 for shells).
type key [4]uint64

func parseNums(m []string, ts string) (key, bool) {
	var k key
	for i := 0; i < 3; i++ {
		n, err := strconv.ParseUint(m[i+1], 10, 64)
		if err != nil {
			return k, false
		}
		k[i] = n
	}
	if ts != "" {
		n, err := strconv.ParseUint(ts, 10, 64)
		if err != nil {
			return k, false
		}
		k[3] = n
	}
	return k, true
}

func parseVersion(v string) (key, bool) {
	m := versionRe.FindStringSubmatch(v)
	if m == nil {
		return key{}, false
	}
	return parseNums(m, m[4])
}

func parseShell(v string) (key, bool) {
	m := shellRe.FindStringSubmatch(v)
	if m == nil {
		return key{}, false
	}
	return parseNums(m, "")
}

func cmpKey(a, b key) int {
	for i := range a {
		if a[i] != b[i] {
			if a[i] < b[i] {
				return -1
			}
			return 1
		}
	}
	return 0
}

// ValidVersion reports whether v is a bundle version (<semver>-ui.<yyyymmddhhmmss>).
func ValidVersion(v string) bool { _, ok := parseVersion(v); return ok }

// ValidShell reports whether v is a plain MAJOR.MINOR.PATCH shell version.
func ValidShell(v string) bool { _, ok := parseShell(v); return ok }

// CompareVersions orders bundle versions (-1, 0, 1); ok is false when either is malformed.
func CompareVersions(a, b string) (int, bool) {
	ka, oka := parseVersion(a)
	kb, okb := parseVersion(b)
	return cmpKey(ka, kb), oka && okb
}

// Compatible reports whether a bundle needing minShell runs on shell (minShell <= shell).
func Compatible(minShell, shell string) bool {
	m, ok1 := parseShell(minShell)
	s, ok2 := parseShell(shell)
	return ok1 && ok2 && cmpKey(m, s) <= 0
}

// TreeHash hashes files (slash paths) deterministically: sha256 over, for each path in sorted
// order, "<path>\x00<hex sha256 of content>\n". desktop/scripts/build-ui-bundle.ts mirrors it.
func TreeHash(files map[string][]byte) string {
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	h := sha256.New()
	for _, n := range names {
		s := sha256.Sum256(files[n])
		fmt.Fprintf(h, "%s\x00%s\n", n, hex.EncodeToString(s[:]))
	}
	return hex.EncodeToString(h.Sum(nil))
}

const maxBundleBytes = 256 << 20

// Read parses a bundle tar into its manifest and files (manifest excluded from files).
func Read(r io.Reader) (Manifest, map[string][]byte, error) {
	var m Manifest
	files := map[string][]byte{}
	var raw []byte
	seen := map[string]bool{}
	tr := tar.NewReader(r)
	var total int64
	for {
		hd, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return m, nil, bad("unreadable tar: " + err.Error())
		}
		if hd.Typeflag == tar.TypeDir {
			continue
		}
		if hd.Typeflag != tar.TypeReg {
			return m, nil, bad("unsupported entry type for " + hd.Name)
		}
		name := path.Clean(strings.TrimPrefix(hd.Name, "./"))
		if strings.ContainsAny(hd.Name, "\\\x00") || name == "." || path.IsAbs(name) || name == ".." || strings.HasPrefix(name, "../") {
			return m, nil, bad("unsafe path " + hd.Name)
		}
		total += hd.Size
		if total > maxBundleBytes {
			return m, nil, bad("bundle too large")
		}
		b, err := io.ReadAll(tr)
		if err != nil {
			return m, nil, bad(err.Error())
		}
		if _, dup := seen[name]; dup {
			return m, nil, bad("duplicate entry " + hd.Name)
		}
		seen[name] = true
		if name == ManifestName {
			raw = b
			continue
		}
		files[name] = b
	}
	if raw == nil {
		return m, nil, bad(ManifestName + " missing")
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, nil, bad(ManifestName + " invalid: " + err.Error())
	}
	if !ValidVersion(m.Version) || !ValidShell(m.MinShell) {
		return m, nil, bad("manifest version must be <x.y.z>-ui.<yyyymmddhhmmss> and min_shell <x.y.z>")
	}
	if len(files) == 0 || files["index.html"] == nil {
		return m, nil, bad("bundle has no index.html")
	}
	return m, files, nil
}

// Install verifies the bundle at bundlePath and extracts it to root/<version>, then prunes
// all but the newest Keep versions. Nothing is written when verification fails.
func Install(bundlePath, root string) (Manifest, string, error) {
	f, err := os.Open(bundlePath)
	if err != nil {
		return Manifest{}, "", err
	}
	defer f.Close()
	m, files, err := Read(f)
	if err != nil {
		return m, "", err
	}
	if got := TreeHash(files); got != m.SHA256 {
		return m, "", efkerr.New("UI_BUNDLE_INVALID", "sha256 mismatch: manifest "+m.SHA256+", contents "+got)
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return m, "", err
	}
	tmp, err := os.MkdirTemp(root, ".incoming-")
	if err != nil {
		return m, "", err
	}
	defer os.RemoveAll(tmp)
	for n, b := range files {
		p := filepath.Join(tmp, filepath.FromSlash(n))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return m, "", err
		}
		if err := os.WriteFile(p, b, 0o644); err != nil {
			return m, "", err
		}
	}
	mj, _ := json.Marshal(m)
	if err := os.WriteFile(filepath.Join(tmp, ManifestName), mj, 0o644); err != nil {
		return m, "", err
	}
	dst := filepath.Join(root, m.Version)
	if err := os.RemoveAll(dst); err != nil {
		return m, "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		return m, "", err
	}
	st := StateDir(root)
	if err := os.MkdirAll(st, 0o755); err != nil {
		return m, dst, err
	}
	ij, _ := json.Marshal(map[string]string{"installed_at": time.Now().UTC().Format(time.RFC3339)})
	if err := os.WriteFile(filepath.Join(st, m.Version+".install.json"), ij, 0o644); err != nil {
		return m, dst, err
	}
	return m, dst, prune(root)
}

// prune keeps the Keep highest versions by semver order (never mtimes) and removes the
// ui-state files of the versions it deletes.
func prune(root string) error {
	ents, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	var vs []string
	for _, e := range ents {
		if e.IsDir() && ValidVersion(e.Name()) {
			vs = append(vs, e.Name())
		}
	}
	sort.Slice(vs, func(i, j int) bool { c, _ := CompareVersions(vs[i], vs[j]); return c > 0 })
	st := StateDir(root)
	for i := Keep; i < len(vs); i++ {
		if err := os.RemoveAll(filepath.Join(root, vs[i])); err != nil {
			return err
		}
		for _, ext := range []string{".install.json", ".pending", ".bad"} {
			if err := os.Remove(filepath.Join(st, vs[i]+ext)); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}

func bad(msg string) error { return efkerr.New("UI_BUNDLE_INVALID", msg) }

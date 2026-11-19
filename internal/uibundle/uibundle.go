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

var versionRe = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$`)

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
	if !versionRe.MatchString(m.Version) || m.MinShell == "" {
		return m, nil, bad("manifest needs a safe version and min_shell")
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
	// Touch so "newest" means most recently installed, even when reinstalling an old version.
	now := time.Now()
	_ = os.Chtimes(dst, now, now)
	return m, dst, prune(root)
}

func prune(root string) error {
	ents, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	type v struct {
		name string
		mod  int64
	}
	var vs []v
	for _, e := range ents {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		vs = append(vs, v{e.Name(), info.ModTime().UnixNano()})
	}
	sort.Slice(vs, func(i, j int) bool {
		if vs[i].mod != vs[j].mod {
			return vs[i].mod > vs[j].mod
		}
		return vs[i].name > vs[j].name
	})
	for i := Keep; i < len(vs); i++ {
		if err := os.RemoveAll(filepath.Join(root, vs[i].name)); err != nil {
			return err
		}
	}
	return nil
}

func bad(msg string) error { return efkerr.New("UI_BUNDLE_INVALID", msg) }

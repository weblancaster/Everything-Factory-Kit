package discover

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"regexp"
	"sort"
	"strings"
	"testing/fstest"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/kit"
)

const (
	lsRemoteTimeout = 15 * time.Second
	archiveTimeout  = 30 * time.Second
	maxArchiveGz    = 20 << 20
	maxArchiveTar   = 100 << 20
	maxEntries      = 10000
	maxRegular      = 5000
)

var sha40 = regexp.MustCompile(`^[0-9a-f]{40}$`)

var (
	// errArchiveTooLarge is what readArchive returns for every size-cap failure (gzip bytes, tar
	// bytes, entries, files), so callers can tell a repo that is over a cap from a failed download.
	errArchiveTooLarge = fetchFailed("archive too large")
	// ResolveSkill's two refusals: no SKILL.md is named after the skill, or only SKILL.md files
	// under a deprecated/ directory are.
	errSkillMissing    = errors.New("skill not found")
	errSkillDeprecated = errors.New("skill only under deprecated/")
)

// SkillBundle is a fetched, pinned skill: its files (relative to Dir) and the audit verdict.
type SkillBundle struct {
	Sha    string
	Dir    string // winning dir inside the repo ("." = repo root)
	Source string // <owner>/<repo>@<sha>:<dir>
	Files  fstest.MapFS
	Audit  kit.Audit
}

func fetchFailed(format string, a ...any) error {
	return efkerr.New("KIT_FETCH_FAILED", fmt.Sprintf(format, a...))
}

// ResolveSkill finds the directory of skillID in files (paths relative to the repo root; "." is
// the root). It is the one rule `efk discover` and `efk kit add` locate a skill with. Candidates in
// order: skills/<id>, <id>, the root, then every other directory holding a SKILL.md at any depth,
// fewest path segments first, then in byte order. A candidate wins only if its SKILL.md
// frontmatter name equals skillID and no parent directory is named deprecated (any case; the
// skill directory's own name does not count). It returns errSkillDeprecated when only such
// directories match and errSkillMissing when none does.
func ResolveSkill(files fs.FS, skillID string) (string, error) {
	deprecated := false
	wins := func(dir string) bool {
		if !skillNamed(files, dir, skillID) {
			return false
		}
		if underDeprecated(dir) {
			deprecated = true
			return false
		}
		return true
	}
	for _, d := range []string{"skills/" + skillID, skillID, "."} {
		if wins(d) {
			return d, nil
		}
	}
	var dirs []string
	_ = fs.WalkDir(files, ".", func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() && path.Base(p) == "SKILL.md" {
			dirs = append(dirs, path.Dir(p))
		}
		return nil
	})
	sort.Slice(dirs, func(i, j int) bool {
		if a, b := strings.Count(dirs[i], "/"), strings.Count(dirs[j], "/"); a != b {
			return a < b
		}
		return dirs[i] < dirs[j]
	})
	for _, d := range dirs {
		if wins(d) {
			return d, nil
		}
	}
	if deprecated {
		return "", errSkillDeprecated
	}
	return "", errSkillMissing
}

// underDeprecated reports whether a parent directory of dir is named deprecated (any case).
func underDeprecated(dir string) bool {
	segs := strings.Split(dir, "/")
	for _, s := range segs[:len(segs)-1] {
		if strings.EqualFold(s, "deprecated") {
			return true
		}
	}
	return false
}

func joinDir(dir, name string) string {
	if dir == "." {
		return name
	}
	return dir + "/" + name
}

func skillNamed(files fs.FS, dir, skillID string) bool {
	b, err := fs.ReadFile(files, joinDir(dir, "SKILL.md"))
	if err != nil {
		return false
	}
	name, _ := kit.Frontmatter(string(b))
	return name == skillID
}

type archive struct {
	files   fstest.MapFS
	others  map[string]string // stripped name -> kind, for non-regular entries
	reasons []string          // unsafe entry names
}

// readArchive reads the whole tar.gz into memory (nothing touches disk) under the size caps.
func readArchive(r io.Reader) (*archive, error) {
	gz, err := io.ReadAll(io.LimitReader(r, maxArchiveGz+1))
	if err != nil {
		return nil, fetchFailed("archive download: %v", err)
	}
	if len(gz) > maxArchiveGz {
		return nil, errArchiveTooLarge
	}
	zr, err := gzip.NewReader(bytes.NewReader(gz))
	if err != nil {
		return nil, fetchFailed("archive: %v", err)
	}
	lim := &io.LimitedReader{R: zr, N: maxArchiveTar + 1}
	tr := tar.NewReader(lim)
	a := &archive{files: fstest.MapFS{}, others: map[string]string{}}
	entries, regular := 0, 0
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			if lim.N <= 0 {
				return nil, errArchiveTooLarge
			}
			return nil, fetchFailed("archive: %v", err)
		}
		if h.Typeflag == tar.TypeXGlobalHeader {
			continue
		}
		raw := strings.TrimSuffix(h.Name, "/")
		if h.Typeflag == tar.TypeDir && raw != "" && !strings.Contains(raw, "/") && !strings.HasPrefix(raw, "/") {
			continue // the archive's own root directory
		}
		entries++
		if entries > maxEntries {
			return nil, errArchiveTooLarge
		}
		name, ok := stripName(h.Name)
		if !ok {
			a.reasons = append(a.reasons, fmt.Sprintf("archive entry %q: unsafe path is not allowed", h.Name))
			continue
		}
		switch h.Typeflag {
		case tar.TypeReg:
			regular++
			if regular > maxRegular {
				return nil, errArchiveTooLarge
			}
			b, err := io.ReadAll(tr)
			if err != nil {
				if lim.N <= 0 {
					return nil, errArchiveTooLarge
				}
				return nil, fetchFailed("archive: %v", err)
			}
			a.files[name] = &fstest.MapFile{Data: b, Mode: 0o600}
		case tar.TypeDir:
		case tar.TypeSymlink:
			a.others[name] = "symlink"
		case tar.TypeLink:
			a.others[name] = "hardlink"
		default:
			a.others[name] = fmt.Sprintf("entry type %q", string(h.Typeflag))
		}
	}
	if lim.N <= 0 {
		return nil, errArchiveTooLarge
	}
	return a, nil
}

// stripName drops the first path component and validates the rest.
func stripName(raw string) (string, bool) {
	if strings.HasPrefix(raw, "/") || strings.ContainsAny(raw, "\\\x00") {
		return "", false
	}
	raw = strings.TrimSuffix(raw, "/")
	_, rest, found := strings.Cut(raw, "/")
	if !found || rest == "" {
		return "", false
	}
	for _, c := range strings.Split(rest, "/") {
		if c == ".." {
			return "", false
		}
	}
	if path.Clean(rest) != rest || !fs.ValidPath(rest) || rest == "." {
		return "", false
	}
	return rest, true
}

// fetchArchive downloads the tar.gz at url through env.archive and reads it under the size caps,
// all within archiveTimeout. what names the archive in a download error.
func fetchArchive(ctx context.Context, env Env, url, what string) (*archive, error) {
	ctx, cancel := context.WithTimeout(ctx, archiveTimeout)
	defer cancel()
	rc, err := env.archive(ctx, url)
	if err != nil {
		return nil, fetchFailed("archive %s: %v", what, err)
	}
	defer func() { _ = rc.Close() }()
	return readArchive(rc)
}

// codeloadURL is the tar.gz archive of ref (a commit sha or HEAD) of repo, "<owner>/<repo>".
func codeloadURL(repo, ref string) string {
	return "https://codeload.github.com/" + repo + "/tar.gz/" + ref
}

// FetchSkill pins owner/repo HEAD with `git ls-remote`, downloads the archive of that sha,
// locates the skill with ResolveSkill, and audits exactly its subtree. Nothing is written to
// disk. Failures to reach or read the source, a skill that is not in the repo and a skill found
// only under deprecated/ are KIT_FETCH_FAILED; an audit failure is reported in Audit.
func FetchSkill(ctx context.Context, env Env, owner, repo, skillID string) (SkillBundle, error) {
	repoURL := "https://github.com/" + owner + "/" + repo
	lctx, cancel := context.WithTimeout(ctx, lsRemoteTimeout)
	out, err := env.lsRemote(lctx, repoURL)
	cancel()
	if err != nil {
		return SkillBundle{}, fetchFailed("git ls-remote %s/%s: %v", owner, repo, err)
	}
	var sha string
	if f := strings.Fields(strings.SplitN(out, "\n", 2)[0]); len(f) > 0 {
		sha = f[0]
	}
	if !sha40.MatchString(sha) {
		return SkillBundle{}, fetchFailed("git ls-remote %s/%s: no commit sha for HEAD", owner, repo)
	}
	a, err := fetchArchive(ctx, env, codeloadURL(owner+"/"+repo, sha), fmt.Sprintf("%s/%s@%s", owner, repo, sha[:7]))
	if err != nil {
		return SkillBundle{}, err
	}
	dir, err := ResolveSkill(a.files, skillID)
	if errors.Is(err, errSkillDeprecated) {
		return SkillBundle{}, fetchFailed("skill %s is only under deprecated/ in %s@%s", skillID, repo, sha[:7])
	}
	if err != nil { // errSkillMissing
		return SkillBundle{}, fetchFailed("skill %s not found in %s@%s", skillID, repo, sha[:7])
	}
	prefix := ""
	if dir != "." {
		prefix = dir + "/"
	}
	files := fstest.MapFS{}
	for n, f := range a.files {
		if strings.HasPrefix(n, prefix) {
			files[strings.TrimPrefix(n, prefix)] = f
		}
	}
	reasons := append([]string(nil), a.reasons...)
	for n, kind := range a.others {
		if strings.HasPrefix(n, prefix) {
			reasons = append(reasons, fmt.Sprintf("%s: %s is not allowed", strings.TrimPrefix(n, prefix), kind))
		}
	}
	au := kit.AuditSkill(files)
	if len(reasons) > 0 {
		au.Pass = false
		au.Name, au.Description = "", ""
		au.Reasons = append(au.Reasons, reasons...)
		sort.Strings(au.Reasons)
	}
	return SkillBundle{Sha: sha, Dir: dir, Source: fmt.Sprintf("%s/%s@%s:%s", owner, repo, sha, dir), Files: files, Audit: au}, nil
}
